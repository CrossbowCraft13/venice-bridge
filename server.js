/**
 * server.js — local OpenAI-compatible API server.
 *
 *   GET  /health                 liveness + account status
 *   GET  /v1/models              model list (live via the session, static fallback)
 *   POST /v1/chat/completions    streaming + non-streaming chat, tool emulation
 *   POST /__bridge/event         internal: events from the hidden page
 *
 * Binds to 127.0.0.1 only. Any bearer key is accepted unless BRIDGE_KEY is set.
 */
const http = require("http");
const { runChat, handleEventPost } = require("./upstream");
const { buildVeniceBody, extractEnvelope, sanitizeReplyText, vMessage } = require("./translate");
const { MODELS, DEFAULT_MODEL, resolveModelId } = require("./models");

const HOST = "127.0.0.1";
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "*",
};

const FORMAT_REMINDER =
  '(format reminder) Your previous reply did not follow the required protocol. Reply again with ONLY the JSON envelope: {"content": string, "status": "continue"|"done"|"ask", "tool_calls": [{ "id", "name", "arguments" }]}';
const CONTINUE_REMINDER =
  '(format reminder) Do not describe what you could do — do it. If a tool is needed to answer, set status to "continue" and put the call(s) in "tool_calls" now. If the result is already in this conversation, state it. Reply with ONLY the JSON envelope.';
const EMPTY_REMINDER =
  '(format reminder) Your previous reply was empty. Reply again with ONLY the JSON envelope: {"content": string, "status": "continue"|"done"|"ask", "tool_calls": []}';
const nativeCallReminder = (attempted) =>
  `(format reminder) Your tools work — but the ONLY way to call one is through the JSON envelope's "tool_calls" field with its {"id", "name", "arguments"} shape.${attempted && attempted.length ? ` You tried to call ${attempted.map((t) => `"${t}"`).join(", ")} natively — that syntax does nothing here; put the same call in "tool_calls" instead.` : " Native tool syntax does nothing here."} Reply again with ONLY the envelope.`;

/** Venice's own agent loop inside one response: past this many tool-parsing
 * steps the model is looping on "Tool not found" and the turn is wasted. */
const SERVER_LOOP_STEPS = 3;

const JUDGE_MODEL = process.env.VENICE_BRIDGE_JUDGE_MODEL || "qwen3-5-35b-a3b";
const JUDGE_TIMEOUT_MS = Number(process.env.VENICE_BRIDGE_JUDGE_TIMEOUT || 45_000);
const JUDGE_PROMPT = (request, reply) =>
  [
    "Decide whether an AI assistant's reply completed the user's request. The assistant has tools available but used none in this reply.",
    "",
    "User request:",
    request,
    "",
    "Assistant reply:",
    reply,
    "",
    "Verdicts:",
    '- finished: the reply contains the actual result the user asked for',
    "- needs_user: the reply asks the user a question only they can answer",
    "- stopped_early: the reply describes intent, plans ahead, or says what it could do, instead of providing the result",
    "",
    "Answer with exactly one word: finished, needs_user, or stopped_early.",
  ].join("\n");

class ApiServer {
  /**
   * @param {object} deps
   * @param {() => Electron.BrowserWindow|null} deps.getBridgeWindow
   * @param {() => Promise<{signedIn: boolean, email: string|null}>} deps.getAuth
   * @param {() => object[]} deps.getLiveModels   cached live model list
   * @param {(line: string) => void} deps.log
   * @param {string|null} deps.requiredKey
   */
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
      if (!res.headersSent) {
        try {
          this.send(res, 500, { error: { message: err.message, type: "internal_error" } });
        } catch (e) {}
      } else if (!res.writableEnded) {
        try {
          res.end();
        } catch (e) {}
      }
    }
  }

  modelList() {
    const live = this.deps.getLiveModels();
    const models = live && live.length ? live : Object.entries(MODELS).map(([id, m]) => ({ id, name: m.name, context_length: m.context }));
    return models.map((m) => ({
      id: m.id,
      object: "model",
      created: 1700000000,
      // owned_by "vllm" + max_model_len let vLLM-style clients (opencode,
      // OpenWebUI, ...) auto-discover this endpoint's catalogue.
      owned_by: "vllm",
      name: m.name,
      context_length: m.context_length || m.context,
      max_model_len: m.context_length || m.context || 128000,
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
   * Returns the collected state; sets state.serverLoop when Venice's own
   * agent loop ran past SERVER_LOOP_STEPS (the stream is aborted then).
   */
  async attempt(win, vBody, { res, logTag, wantsStream, expectsTools }) {
    const state = { text: "", reasoning: "", serverLoop: false, nativeTools: [] };
    const eventCounts = {};
    const itemTypes = new Map();
    const stepIds = new Set();
    const { events, abort } = runChat(win, vBody);

    try {
      for await (const evt of events) {
        eventCounts[evt.type || "?"] = (eventCounts[evt.type || "?"] || 0) + 1;
        switch (evt.type) {
          case "response.output_item.added": {
            if (evt.item && evt.item.type) {
              itemTypes.set(evt.output_index, evt.item.type);
              if (evt.item.type === "veniceai:tool_call_generation" && evt.item.id) {
                stepIds.add(evt.item.id);
                if (stepIds.size > SERVER_LOOP_STEPS) {
                  this.log(`~ ${logTag}: Venice's own tool loop is spinning (${stepIds.size} steps) — aborting and retrying`);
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
    if (!state.text && !state.reasoning) {
      this.log(`~ ${logTag}: upstream returned no content events: ${JSON.stringify(eventCounts)}`);
    }
    return state;
  }

  /** The judge: a second model call deciding whether a no-tool-call reply may end the turn. */
  async judge(win, userRequest, reply) {
    const modelId = resolveModelId(JUDGE_MODEL) || DEFAULT_MODEL;
    const body = {
      modelId,
      systemPrompt: { instructions: "" },
      messages: [vMessage("user", JUDGE_PROMPT(userRequest, reply))],
      tools: [],
      clientTools: [],
      reasoningMode: "disabled",
    };
    const run = runChat(win, body);
    const runEvents = run.events;
    try {
      const run = runChat(win, body);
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
      const verdict = (result || "").toLowerCase();
      if (verdict.includes("stopped_early")) return "stopped_early";
      if (verdict.includes("needs_user")) return "needs_user";
      if (verdict.includes("finished")) return "finished";
      return null;
    } catch (e) {
      return null; // a judge failure never blocks the reply
    } finally {
      // abandoning the race must not leak the upstream job
      try {
        await runEvents.return(null);
      } catch (e) {}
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

    const modelId = resolveModelId(openaiReq.model) || DEFAULT_MODEL;
    const { expectsTools, body } = buildVeniceBody(openaiReq);
    body.modelId = modelId;
    const wantsStream = !!openaiReq.stream;
    const t0 = Date.now();
    const logTag = openaiReq.model || modelId;

    if (wantsStream) {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
        ...CORS,
      });
      res.write(": connected\n\n");
    }

    const lastMsg = openaiReq.messages[openaiReq.messages.length - 1];
    const afterToolResult = !!lastMsg && lastMsg.role === "tool";
    const lastUserText = (() => {
      for (let i = openaiReq.messages.length - 1; i >= 0; i--) {
        const m = openaiReq.messages[i];
        if (m.role === "user") return typeof m.content === "string" ? m.content : JSON.stringify(m.content);
      }
      return "";
    })();

    try {
      let state = await this.attempt(win, body, { res, logTag, wantsStream, expectsTools });
      let envelope = expectsTools ? extractEnvelope(state.text) : { ok: false, text: state.text };
      let judgeUsed = false;

      // Retry ladder for tool-emulated turns. Budget: 2 format retries, 1 judge retry.
      if (expectsTools) {
        let formatRetries = 0;
        for (;;) {
          const empty = !state.text.trim();
          const continueNoCall = envelope.ok && envelope.status === "continue" && !envelope.calls.length;
          const prose = !envelope.ok && !empty;
          const trigger =
            state.serverLoop ? nativeCallReminder(state.nativeTools)
            : empty ? EMPTY_REMINDER
            : continueNoCall ? CONTINUE_REMINDER
            : prose && !afterToolResult ? FORMAT_REMINDER
            : null;
          if (!trigger || formatRetries >= 2) break;
          formatRetries++;
          this.log(`~ ${logTag}: retry ${formatRetries} (${state.serverLoop ? "server tool loop" : empty ? "empty reply" : continueNoCall ? "continue without calls" : "prose instead of envelope"})`);
          const retryBody = JSON.parse(JSON.stringify(body));
          retryBody.messages.push(vMessage("user", trigger));
          const retryState = await this.attempt(win, retryBody, { res, logTag, wantsStream, expectsTools });
          const retryEnvelope = extractEnvelope(retryState.text);
          // preferAnswer: a blank or invalid retry never replaces a real answer
          if (retryState.text.trim() && (retryEnvelope.ok || !envelope.ok)) {
            state = retryState;
            envelope = retryEnvelope;
          }
          if (!state.serverLoop) break; // only server-loop triggers stack
        }

        // Judge: a first-turn reply that used no tools may have stopped early.
        if (
          envelope.ok &&
          !envelope.calls.length &&
          !afterToolResult &&
          !state.serverLoop &&
          !judgeUsed
        ) {
          judgeUsed = true;
          const verdict = await this.judge(win, lastUserText, envelope.content || state.text);
          if (verdict === "stopped_early") {
            this.log(`~ ${logTag}: judge says stopped early — retrying with a nudge`);
            const retryBody = JSON.parse(JSON.stringify(body));
            retryBody.messages.push(vMessage("user", CONTINUE_REMINDER));
            const retryState = await this.attempt(win, retryBody, { res, logTag, wantsStream, expectsTools });
            const retryEnvelope = extractEnvelope(retryState.text);
            if (retryState.text.trim()) {
              state = retryState;
              envelope = retryEnvelope;
            }
          } else if (verdict) {
            this.log(`  · ${logTag}: judge verdict: ${verdict}`);
          }
        }
      }

      const usage = {
        prompt_tokens: Math.ceil((body.messages.reduce((n, m) => n + m.content[0].text.length, 0) + (body.systemPrompt.instructions || "").length) / 4),
        completion_tokens: Math.ceil((state.text.length + state.reasoning.length) / 4),
        total_tokens: 0,
      };
      usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;

      if (wantsStream) {
        const id = "venice-" + Date.now();
        if (expectsTools) {
          if (envelope.ok && envelope.calls.length) {
            if (state.reasoning) this.sseChunk(res, this.openAiChunk(id, logTag, { reasoning_content: state.reasoning }, null));
            envelope.calls.forEach((call, index) => {
              this.sseChunk(res, this.openAiChunk(id, logTag, {
                tool_calls: [{ index, id: call.id, type: "function", function: { name: call.function.name, arguments: call.function.arguments } }],
              }, null));
            });
            this.sseChunk(res, this.openAiChunk(id, logTag, {}, "tool_calls", { usage }));
          } else {
            const content = envelope.ok ? envelope.content : sanitizeReplyText(state.text);
            this.sseChunk(res, this.openAiChunk(id, logTag, { reasoning_content: state.reasoning || undefined, content }, null));
            this.sseChunk(res, this.openAiChunk(id, logTag, {}, "stop", { usage }));
          }
        } else {
          this.sseChunk(res, this.openAiChunk(id, logTag, {}, "stop", { usage }));
        }
        this.sseDone(res);
        res.end();
        this.log(`✓ ${logTag} streamed ${usage.completion_tokens}tok in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      } else {
        let message, finish;
        if (expectsTools && envelope.ok && envelope.calls.length) {
          message = { role: "assistant", content: envelope.content || null, tool_calls: envelope.calls.map((c) => ({ id: c.id, type: "function", function: { name: c.function.name, arguments: c.function.arguments } })) };
          finish = "tool_calls";
        } else {
          message = { role: "assistant", content: envelope.ok ? envelope.content : sanitizeReplyText(state.text) };
          finish = "stop";
        }
        if (state.reasoning) message.reasoning_content = state.reasoning;
        this.send(res, 200, {
          id: "venice-" + Date.now(),
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: logTag,
          choices: [{ index: 0, message, finish_reason: finish }],
          usage,
        });
        this.log(`✓ ${logTag} completed ${usage.completion_tokens}tok in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      }
    } catch (err) {
      this.log(`✗ ${logTag}: ${err.message}`);
      if (wantsStream) {
        try {
          res.write(`data: ${JSON.stringify({ error: { message: err.message, type: err.status === 401 ? "authentication_error" : "upstream_error", code: err.status || 502 } })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        } catch (e) {
          /* client already gone */
        }
      } else if (!res.headersSent) {
        const status = err.status === 401 ? 401 : err.status === 400 || err.status === 404 ? err.status : 502;
        this.apiError(res, status, err.message, err.status === 401 ? "authentication_error" : "upstream_error");
      } else {
        res.end();
      }
    }
  }
}

module.exports = { ApiServer, HOST };
