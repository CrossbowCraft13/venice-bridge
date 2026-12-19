/**
 * server.js — local OpenAI-compatible API server.
 *
 *   GET  /health                 liveness + account status
 *   GET  /v1/models              model list (live via the session, static fallback)
 *   POST /v1/chat/completions    streaming + non-streaming chat, tool emulation
 *   POST /__bridge/event         internal: events from the hidden page
 *
 * Binds to 127.0.0.1 only. Any bearer key is accepted unless BRIDGE_KEY is set.
 *
 * The retry/decision engine mirrors the measured reference design:
 * structural retry triggers with dedicated reminders, a judge only for the
 * case structure cannot settle (a reply that ends right after a tool result),
 * separate format/judge budgets, and an explicit pick of the best reply.
 */
const http = require("http");
const { runChat, handleEventPost } = require("./upstream");
const {
  buildVeniceBody,
  withRetryReminder,
  withPlainRetry,
  readEnvelope,
  isEmptyAnswer,
  sanitizeReplyText,
  dedupeDoubledText,
  buildJudgeRequest,
  judgeDecision,
  validateCallArgs,
  REMINDERS,
} = require("./translate");
const { MODELS, resolveModelId } = require("./models");

const HOST = "127.0.0.1";
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "*",
};

/** Venice's own agent loop inside one response: past this many tool-parsing
 * steps the model is looping on "Tool not found" and the turn is wasted. */
const SERVER_LOOP_STEPS = 3;

const JUDGE_MODEL = process.env.VENICE_BRIDGE_JUDGE_MODEL || "qwen3-5-35b-a3b";
const JUDGE_TIMEOUT_MS = Number(process.env.VENICE_BRIDGE_JUDGE_TIMEOUT || 45_000);

class ApiServer {
  constructor(deps) {
    this.deps = deps;
    this.server = http.createServer((req, res) => this.route(req, res));
    // client disconnects mid-request must never take the process down
    this.server.on("clientError", (err, socket) => {
      try {
        socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      } catch (e) {}
    });
  }

  listen(port) {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, HOST, () => resolve(port));
    });
  }

  log(line) {
    this.deps.log(line);
  }

  send(res, status, body, extra) {
    res.writeHead(status, { "content-type": "application/json", ...CORS, ...(extra || {}) });
    res.end(JSON.stringify(body));
  }

  readBody(req, limit = 64 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on("data", (c) => {
        size += c.length;
        if (size > limit) {
          reject(new Error("request body too large"));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
  }

  async route(req, res) {
    const url = new URL(req.url, `http://${HOST}`);
    // aborted requests surface as 'error' events; never let them crash us
    res.on("error", () => {});
    req.on("error", () => {});
    try {
      if (req.method === "OPTIONS") {
        res.writeHead(204, CORS);
        res.end();
        return;
      }
      if (url.pathname === "/__bridge/event" && req.method === "POST") {
        const id = url.searchParams.get("id") || "";
        const body = await this.readBody(req);
        if (!handleEventPost(id, body)) this.log(`~ event post for unknown job ${id.slice(0, 8)}`);
        res.writeHead(200, CORS);
        res.end('{"ok":true}');
        return;
      }
      if (url.pathname === "/health" && req.method === "GET") {
        const auth = await this.deps.getAuth();
        this.send(res, 200, { ok: true, service: "venice-bridge", signedIn: auth.signedIn, account: auth.email, models: this.modelList().length });
        return;
      }
      if (url.pathname === "/v1/models" && req.method === "GET") {
        this.send(res, 200, { object: "list", data: this.modelList() });
        return;
      }
      if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
        await this.handleChat(req, res);
        return;
      }
      this.send(res, 404, { error: { message: `no route: ${req.method} ${url.pathname}`, type: "not_found" } });
    } catch (err) {
      this.log(`! ${req.method} ${url.pathname}: ${err.message}`);
      try {
        if (!res.headersSent) this.send(res, 500, { error: { message: err.message, type: "internal_error" } });
        else if (!res.writableEnded) res.end();
      } catch (e) {}
    }
  }

  modelList() {
    const live = this.deps.getLiveModels();
    const models = live && live.length ? live : Object.entries(MODELS).map(([id, m]) => ({ id, name: m.name, context_length: m.context }));
    return models.map((m) => ({
      id: m.id,
      object: "model",
      created: 1700000000,
      owned_by: "venice-web",
      name: m.name,
      context_length: m.context_length || m.context,
    }));
  }

  checkAuth(req) {
    if (!this.deps.requiredKey) return true;
    const header = req.headers.authorization || "";
    const key = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    return key === this.deps.requiredKey;
  }

  sseChunk(res, obj) {
    if (res.destroyed || res.writableEnded) return;
    try {
      res.write(`data: ${JSON.stringify(obj)}\n\n`);
    } catch (e) {
      /* client vanished mid-stream */
    }
  }

  sseDone(res) {
    if (res.destroyed || res.writableEnded) return;
    try {
      res.write("data: [DONE]\n\n");
    } catch (e) {}
  }

  openAiChunk(id, model, delta, finish, extra) {
    return {
      id,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(extra || {}),
    };
  }

  apiError(res, status, message, type) {
    this.send(res, status, { error: { message, type: type || "api_error", code: status } });
  }

  /**
   * One upstream generation. Streams deltas when they are safe to forward
   * (never with tool emulation — the buffered text is parsed afterwards).
   * Sets state.serverLoop / state.nativeTools; aborts a spinning Venice tool
   * loop unless stopServerLoop is false. `abortHandle.abort` is set as soon
   * as the job exists so the caller can kill it on client disconnect;
   * `deadline` (epoch ms) hard-caps the attempt, returning partial text.
   */
  async attempt(win, vBody, res, { logTag, wantsStream, expectsTools, stopServerLoop = true, abortHandle = null, deadline = null }) {
    const state = { text: "", reasoning: "", serverLoop: false, nativeTools: [], truncated: false };
    const itemTypes = new Map();
    const stepIds = new Set();
    const { events, abort } = runChat(win, vBody);
    if (abortHandle) abortHandle.abort = abort;

    try {
      for await (const evt of events) {
        if (deadline && Date.now() > deadline) {
          this.log(`~ ${logTag}: attempt hit its time budget (${state.text.length} chars so far) — stopping it`);
          state.truncated = true;
          abort();
          break;
        }
        switch (evt.type) {
          case "response.output_item.added": {
            if (evt.item && evt.item.type) {
              itemTypes.set(evt.output_index, evt.item.type);
              if (evt.item.type === "veniceai:tool_call_generation" && evt.item.id) {
                stepIds.add(evt.item.id);
                if (stopServerLoop && stepIds.size > SERVER_LOOP_STEPS) {
                  this.log(`~ ${logTag}: Venice's own tool loop is spinning (${stepIds.size} steps) — aborting`);
                  state.serverLoop = true;
                  abort();
                  return state;
                }
              }
            }
            break;
          }
          case "veniceai:tool_call_generation.in_progress": {
            for (const tool of evt.detected_tools || []) {
              if (tool && tool.name && !state.nativeTools.includes(tool.name)) state.nativeTools.push(tool.name);
            }
            break;
          }
          case "response.output_text.delta": {
            const delta = evt.delta || "";
            if (itemTypes.get(evt.output_index) === "reasoning") {
              state.reasoning += delta;
              if (wantsStream && !expectsTools) this.sseChunk(res, this.openAiChunk("venice-" + Date.now(), logTag, { reasoning_content: delta }, null));
            } else {
              state.text += delta;
              // with tool emulation the buffered text is parsed into an envelope
              // after the stream, so raw deltas must not reach the client
              if (wantsStream && !expectsTools) this.sseChunk(res, this.openAiChunk("venice-" + Date.now(), logTag, { content: delta }, null));
            }
            break;
          }
          case "response.reasoning_text.delta":
          case "response.reasoning_summary_text.delta": {
            const delta = evt.delta || "";
            state.reasoning += delta;
            if (wantsStream && !expectsTools) this.sseChunk(res, this.openAiChunk("venice-" + Date.now(), logTag, { reasoning_content: delta }, null));
            break;
          }
          case "error":
          case "response.failed": {
            const msg = evt.message || (evt.response && evt.response.error && evt.response.error.message) || "Venice generation failed";
            const err = new Error(msg);
            err.upstream = true;
            throw err;
          }
          case "response.incomplete":
            throw Object.assign(new Error("Venice generation was incomplete"), { upstream: true });
          case "__debug":
            this.log(`  · ${logTag} debug: ${JSON.stringify(evt)}`);
            break;
          default:
            break;
        }
      }
    } finally {
      if (state.serverLoop) abort();
    }
    return state;
  }

  /** The judge: a second model call deciding whether a reply may end the turn. */
  async judge(win, judgeBody) {
    try {
      const run = runChat(win, judgeBody);
      const result = await Promise.race([
        (async () => {
          let text = "";
          for await (const evt of run.events) {
            if (evt.type === "response.output_text.delta") text += evt.delta || "";
            if (evt.type === "error" || evt.type === "response.failed") return null;
          }
          return text;
        })(),
        new Promise((r) => setTimeout(() => r(null), JUDGE_TIMEOUT_MS)),
      ]);
      try {
        await run.events.return(null);
      } catch (e) {}
      if (!result) return null;
      const parsed = result.match(/"verdict"\s*:\s*"([a-z_]+)"/i);
      return parsed ? parsed[1].toLowerCase() : result.trim().toLowerCase().split(/\s|"/)[0] || null;
    } catch (e) {
      return null; // a judge failure never blocks the reply
    }
  }

  async handleChat(req, res) {
    if (!this.checkAuth(req)) {
      return this.apiError(res, 401, "invalid API key (set VENICE_BRIDGE_KEY or clear it in the app)", "authentication_error");
    }
    const win = this.deps.getBridgeWindow();
    if (!win) return this.apiError(res, 503, "bridge browser is not running yet, try again shortly", "service_unavailable");

    const auth = await this.deps.getAuth();
    if (!auth.signedIn) {
      return this.apiError(res, 401, "not signed in to Venice — open the app and sign in through the browser window", "authentication_error");
    }

    const raw = await this.readBody(req);
    let openaiReq;
    try {
      openaiReq = JSON.parse(raw);
    } catch (e) {
      return this.apiError(res, 400, "invalid JSON body", "invalid_request_error");
    }
    if (!Array.isArray(openaiReq.messages) || !openaiReq.messages.length) {
      return this.apiError(res, 400, "messages is required", "invalid_request_error");
    }

    // No default model: resolve what the client asked for (live catalogue
    // first), pass unrecognized ids through for Venice to validate, and
    // reject requests without a model at all.
    const liveIds = (this.deps.getLiveModels() || []).map((m) => m.id);
    const modelId = resolveModelId(openaiReq.model, liveIds) || (openaiReq.model || "").trim();
    if (!modelId) return this.apiError(res, 400, "model is required", "invalid_request_error");
    const { expectsTools, toolNames, body } = buildVeniceBody(openaiReq);
    body.modelId = modelId;
    const wantsStream = !!openaiReq.stream;
    const t0 = Date.now();
    const logTag = openaiReq.model || modelId;

    // A turn may never outlive this budget: when it fires, retries stop and
    // partial text is delivered instead of a client-side timeout.
    const MAX_TURN_MS = Number(process.env.VENICE_BRIDGE_MAX_TURN_MS || 180_000);
    const deadline = t0 + MAX_TURN_MS;

    if (wantsStream) {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "x-accel-buffering": "no",
        ...CORS,
      });
      res.write(": connected\n\n");
    }

    let heartbeat = null;
    try {
      // Kill the upstream job the moment the client gives up: a zombie
      // generation holds Venice's single inference slot and makes every
      // subsequent request queue behind it.
      const abortHandle = { abort: null };
      res.on("close", () => {
        if (!res.writableEnded && abortHandle.abort) {
          this.log(`~ ${logTag}: client gone — aborting upstream job`);
          try {
            abortHandle.abort();
          } catch (e) {}
        }
      });
      // Feed client inactivity timers while the (buffered) generation runs.
      heartbeat = wantsStream
        ? setInterval(() => {
            if (!res.writableEnded && !res.destroyed) res.write(": keepalive\n\n");
          }, 5000)
        : null;

      const opts = { logTag, wantsStream, expectsTools, deadline, abortHandle };
      let state = await this.attempt(win, body, res, opts);
      let message = expectsTools ? readEnvelope(state.text, toolNames) : { tool_calls: null, content: state.text, sawEnvelope: false, problems: [] };

      if (expectsTools) {
        const last = [...openaiReq.messages].reverse().find((m) => m.role !== "system" && m.role !== "developer");
        const lastRole = last ? last.role : "user";
        let judged = 0;
        let formatRetries = 0;
        // A tool call that names a known tool but omits required arguments
        // (thinking modes make models do this) would execute and fail
        // client-side, leaving the model to guess what went wrong. Validate
        // against the client's schemas each iteration and treat missing args
        // as a structural problem so the retry engine asks for them.
        const fns = (openaiReq.tools || []).filter((t) => t && t.type === "function" && t.function);

        for (;;) {
          const argProblems = validateCallArgs(message.tool_calls, fns).filter((p) => !(message.problems || []).includes(p));
          if (argProblems.length) {
            message = { ...message, problems: [...(message.problems || []), ...argProblems] };
            this.log(`  · ${logTag}: tool call args incomplete (${argProblems.join("; ")})`);
          }
          let decision = this.shouldRetry(message, lastRole, toolNames, state);
          if (decision.judge) {
            if (judged >= 2) break;
            judged++;
            const verdict = await this.judge(win, buildJudgeRequest(body, message, resolveModelId(JUDGE_MODEL, liveIds) || modelId));
            if (verdict) this.log(`  · ${logTag}: judge: ${verdict}`);
            decision = judgeDecision(verdict);
          }
          if (!decision.retry) break;
          if (!decision.reason.startsWith("judge:") && formatRetries++ >= 2) break;
          if (Date.now() > deadline) {
            this.log(`~ ${logTag}: out of time budget — delivering what we have`);
            break;
          }

          this.log(`~ ${logTag}: ${decision.reason}, retrying`);
          const retryBody = withRetryReminder(body, decision.reminder);
          // the last allowed retry runs to the end, so the turn always gets an answer
          const retryState = await this.attempt(win, retryBody, res, { ...opts, stopServerLoop: formatRetries < 2 });
          const retryMessage = readEnvelope(retryState.text, toolNames);
          if (this.preferAnswer(retryMessage, message, { replaceAnswer: decision.replaceAnswer })) {
            state = retryState;
            message = retryMessage;
            this.log(`  · ${logTag}: retry improved the reply`);
          } else {
            this.log(`  · ${logTag}: retry did not improve the reply, keeping the first`);
            if (decision.reason.startsWith("judge:")) break;
          }
        }

        // toEnvelope already drops unknown tools from tool_calls and records
        // them in problems. If calls remain, forward them; if the model only
        // tried tools the client does not have, degrade to a text reply —
        // forwarding nothing stalls agents waiting for a tool result.
        if (message.problems && message.problems.length) {
          if (message.tool_calls && message.tool_calls.length) {
            message = { ...message, problems: [] };
          } else {
            const attempted = [...message.problems.join("; ").matchAll(/"([^"]+)" is not an available tool/g)].map((m) => m[1]);
            const note = attempted.length
              ? `I tried to use tool(s) that are not available: ${attempted.join(", ")}. Available tools: ${toolNames.join(", ")}.`
              : `My last reply could not be executed: ${message.problems.join("; ")}.`;
            this.log(`  · ${logTag}: tool calls all invalid (${attempted.join(", ")}) — degrading to text`);
            message = {
              tool_calls: null,
              content: (message.content || "").trim() || note,
              sawEnvelope: true,
              status: "done",
              problems: [],
              brokenEnvelope: false,
            };
          }
        }

        // Last chance before an empty turn: drop the envelope contract and
        // ask for plain prose. Runs to completion (its own native-tool loop
        // is allowed to finish) so the turn always carries real text.
        if (isEmptyAnswer(message)) {
          this.log(`~ ${logTag}: all attempts empty — last-chance plain-text attempt`);
          const plainState = await this.attempt(win, withPlainRetry(body), res, {
            ...opts,
            expectsTools: false,
            stopServerLoop: false,
            deadline: Math.min(deadline, Date.now() + 90_000),
          });
          if (plainState.text.trim()) {
            state = plainState;
            // if the habitually-formatted model produced a clean envelope anyway,
            // salvage its content instead of showing raw JSON
            const salvaged = readEnvelope(plainState.text, toolNames);
            const plainText = salvaged.content && salvaged.content.trim() && !salvaged.brokenEnvelope ? salvaged.content : plainState.text.trim();
            message = {
              tool_calls: null,
              content: sanitizeReplyText(plainText),
              sawEnvelope: true,
              status: "done",
              problems: [],
              brokenEnvelope: false,
            };
            this.log(`  · ${logTag}: last-chance attempt produced ${plainText.length} chars`);
          }
        }

        // Absolute fallback — only reachable if even the plain attempt
        // returned nothing (e.g. upstream hard-failed mid-stream).
        if (isEmptyAnswer(message)) {
          const fallback = state.text.trim() ? sanitizeReplyText(state.text) : REMINDERS.EMPTY_MARKER;
          message.content = fallback || REMINDERS.EMPTY_MARKER;
        }
      } else if (!state.text.trim()) {
        // No-tools request that came back blank: one plain retry, then the
        // marker. (No envelope machinery involved.)
        this.log(`~ ${logTag}: empty reply without tools — one plain retry`);
        const retryState = await this.attempt(win, withRetryReminder(body, REMINDERS.PLAIN_EMPTY_REMINDER), res, {
          ...opts,
          stopServerLoop: false,
          deadline: Math.min(deadline, Date.now() + 90_000),
        });
        if (retryState.text.trim()) {
          state = retryState;
          message.content = retryState.text;
        } else {
          state.text = REMINDERS.EMPTY_MARKER;
          message.content = REMINDERS.EMPTY_MARKER;
        }
      }

      const usage = {
        prompt_tokens: Math.ceil((body.messages.reduce((n, m) => n + m.content[0].text.length, 0) + (body.systemPrompt.instructions || "").length) / 4),
        completion_tokens: Math.ceil((state.text.length + state.reasoning.length) / 4),
        total_tokens: 0,
      };
      usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;

      // guard against the model (or a stream artifact) repeating the whole
      // answer verbatim — users see "it output it twice"
      if (!message.tool_calls) message.content = dedupeDoubledText(message.content || "");

      if (wantsStream) {
        const id = "venice-" + Date.now();
        if (expectsTools) {
          if (message.tool_calls) {
            if (state.reasoning) this.sseChunk(res, this.openAiChunk(id, logTag, { reasoning_content: state.reasoning }, null));
            message.tool_calls.forEach((call, index) => {
              this.sseChunk(res, this.openAiChunk(id, logTag, {
                tool_calls: [{ index, id: call.id, type: "function", function: call.function }],
              }, null));
            });
            this.sseChunk(res, this.openAiChunk(id, logTag, {}, "tool_calls", { usage }));
          } else {
            this.sseChunk(res, this.openAiChunk(id, logTag, { reasoning_content: state.reasoning || undefined, content: message.content }, null));
            this.sseChunk(res, this.openAiChunk(id, logTag, {}, "stop", { usage }));
          }
        } else {
          this.sseChunk(res, this.openAiChunk(id, logTag, {}, "stop", { usage }));
        }
        this.sseDone(res);
        res.end();
        this.log(`✓ ${logTag} streamed ${usage.completion_tokens}tok in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      } else {
        let msg, finish;
        if (expectsTools && message.tool_calls) {
          msg = { role: "assistant", content: message.content || null, tool_calls: message.tool_calls.map((c) => ({ id: c.id, type: "function", function: c.function })) };
          finish = "tool_calls";
          this.log(`  <- tools: ${message.tool_calls.map((c) => `${c.function.name}(${c.function.arguments.slice(0, 80)})`).join(" | ")}`);
        } else {
          msg = { role: "assistant", content: message.content };
          finish = "stop";
        }
        if (state.reasoning) msg.reasoning_content = state.reasoning;
        this.send(res, 200, {
          id: "venice-" + Date.now(),
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: logTag,
          choices: [{ index: 0, message: msg, finish_reason: finish }],
          usage,
        });
        this.log(`✓ ${logTag} completed ${usage.completion_tokens}tok in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      }
    } catch (err) {
      this.log(`✗ ${logTag}: ${err.message}`);
      if (wantsStream) {
        try {
          res.write(`data: ${JSON.stringify({ error: { message: err.message, type: err.status === 401 ? "authentication_error" : "upstream_error", code: err.status || 502 } })}\n\n`);
          // opencode's SDK hard-fails any stream that ends without a
          // finish_reason ("stream ended without finish_reason") and drops the
          // whole step. Close the stream properly and carry the error as
          // content so it surfaces as a normal reply instead.
          this.sseChunk(res, this.openAiChunk("venice-" + Date.now(), logTag, { content: "⚠ " + err.message }, "stop"));
          res.write("data: [DONE]\n\n");
          res.end();
        } catch (e) {
          /* client already gone */
        }
      } else if (!res.headersSent) {
        const status = err.status === 401 ? 401 : err.status === 400 || err.status === 404 ? err.status : 502;
        this.apiError(res, status, err.message, err.status === 401 ? "authentication_error" : "upstream_error");
      } else if (!res.writableEnded) {
        res.end();
      }
    } finally {
      if (heartbeat) clearInterval(heartbeat);
    }
  }

  /**
   * Structural decision: retry this reply? (ported from the reference's
   * shouldRetry) — nothing here reads the prose.
   */
  shouldRetry(message, lastRole, toolNames, state) {
    if (state.serverLoop) return { retry: true, reason: "venice tool loop", reminder: REMINDERS.NATIVE_CALL_REMINDER };
    if (isEmptyAnswer(message) && !message.brokenEnvelope) return { retry: true, reason: "empty reply", reminder: REMINDERS.EMPTY_RETRY_REMINDER };
    if (message.brokenEnvelope && !message.tool_calls) return { retry: true, reason: "unreadable envelope", reminder: REMINDERS.BROKEN_ENVELOPE_REMINDER };
    if (!message.sawEnvelope) return { retry: true, reason: "plain prose reply", reminder: REMINDERS.RETRY_REMINDER };
    if (message.problems && message.problems.length) {
      return {
        retry: true,
        reason: `invalid tool call (${message.problems.join("; ")})`,
        reminder: `your last tool call(s) cannot be executed: ${message.problems.join("; ")}. Send the reply again with complete, valid tool calls. Available tools: ${toolNames.join(", ")}.`,
      };
    }
    if (message.tool_calls) return { retry: false };
    if (message.status === "continue") return { retry: true, reason: "status continue without a tool call", reminder: REMINDERS.CONTINUE_REMINDER };
    if (lastRole === "user") {
      if (message.status === "ask") return { retry: false };
      return { retry: true, reason: "envelope without tool calls", reminder: REMINDERS.RETRY_REMINDER };
    }
    // After a tool result: done, ask, or no status at all. Only a reader of the
    // conversation can tell a finished answer from a stop halfway.
    return { retry: false, judge: true };
  }

  /**
   * Picks between two model replies (ported from the reference's preferAnswer).
   * Executable tool calls win; a non-empty answer beats an empty one; between
   * two real answers the format-compliant one wins.
   */
  preferAnswer(candidate, current, { replaceAnswer = false } = {}) {
    if (!candidate) return false;
    const candidateOk = !!candidate.tool_calls && !(candidate.problems && candidate.problems.length);
    const currentOk = !!(current && current.tool_calls) && !(current.problems && current.problems.length);
    if (candidateOk !== currentOk) return candidateOk;
    if (candidate.tool_calls && !(current && current.tool_calls)) return true;
    if (!candidate.tool_calls && (current && current.tool_calls)) return false;
    if (candidate.tool_calls && current && current.tool_calls) return false;
    const candidateText = (candidate.content || "").trim();
    const currentText = ((current && current.content) || "").trim();
    if (candidateText && !currentText) return true;
    if (!candidateText && currentText) return false;
    if (candidate.brokenEnvelope !== (current && current.brokenEnvelope)) return !candidate.brokenEnvelope;
    if (candidateText && currentText && candidate.sawEnvelope && !(current && current.sawEnvelope)) return true;
    // asked for again because the first answer left the result out
    if (replaceAnswer && candidateText && candidate.sawEnvelope && !(candidate.problems && candidate.problems.length)) return true;
    return false;
  }
}

module.exports = { ApiServer, HOST };
