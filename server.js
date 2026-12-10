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
const { buildVeniceBody, extractEnvelope } = require("./translate");
const { MODELS, DEFAULT_MODEL, resolveModelId } = require("./models");

const HOST = "127.0.0.1";
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "*",
};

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
    res.writeHead(status, {
      "content-type": "application/json",
      ...CORS,
      ...(extra || {}),
    });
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
      if (!res.headersSent) this.send(res, 500, { error: { message: err.message, type: "internal_error" } });
      else res.end();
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
    res.write(`data: ${JSON.stringify(obj)}\n\n`);
  }

  sseDone(res) {
    res.write("data: [DONE]\n\n");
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

    const attempt = async (vBody) => {
      const state = { text: "", reasoning: "" };
      const eventCounts = {};
      const itemTypes = new Map(); // output_index -> item type ("message" | "reasoning" | …)
      for await (const evt of runChat(win, vBody)) {
        eventCounts[evt.type || "?"] = (eventCounts[evt.type || "?"] || 0) + 1;
        switch (evt.type) {
          case "response.output_item.added": {
            if (evt.item && evt.item.type) itemTypes.set(evt.output_index, evt.item.type);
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
      if (!state.text && !state.reasoning) {
        this.log(`~ ${logTag}: upstream returned no content events: ${JSON.stringify(eventCounts)}`);
      }
      return state;
    };

    try {
      let state = await attempt(body);

      // Tool emulation: parse the envelope, retry once if the model misbehaved.
      let envelope = { ok: false, text: state.text };
      if (expectsTools) {
        envelope = extractEnvelope(state.text);
        const empty = !state.text.trim();
        if ((!envelope.ok && !empty) || empty) {
          this.log(`~ ${logTag}: envelope ${empty ? "empty" : "unparseable"}, retrying once with a reminder`);
          const retryBody = JSON.parse(JSON.stringify(body));
          retryBody.messages.push({
            id: `reminder-${Date.now()}`,
            type: "message",
            status: "completed",
            role: "user",
            content: [{
              type: "output_text",
              text: '(format reminder) Your previous reply did not follow the required JSON envelope. Reply again with ONLY the envelope: {"content": string, "status": "continue"|"done"|"ask", "tool_calls": [{ "id", "name", "arguments" }]}',
              annotations: [],
            }],
          });
          const retryState = await attempt(retryBody);
          state.text = retryState.text || state.text;
          state.reasoning = state.reasoning || retryState.reasoning;
          envelope = extractEnvelope(state.text);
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
            // replay reasoning first (it was buffered), then the calls
            if (state.reasoning) this.sseChunk(res, this.openAiChunk(id, logTag, { reasoning_content: state.reasoning }, null));
            envelope.calls.forEach((call, index) => {
              this.sseChunk(res, this.openAiChunk(id, logTag, {
                tool_calls: [{ index, id: call.id, type: "function", function: { name: call.function.name, arguments: call.function.arguments } }],
              }, null));
            });
            this.sseChunk(res, this.openAiChunk(id, logTag, {}, "tool_calls", { usage }));
          } else {
            const content = envelope.ok ? envelope.content : state.text;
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
          message = { role: "assistant", content: envelope.ok ? envelope.content : state.text };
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
        res.write(`data: ${JSON.stringify({ error: { message: err.message, type: err.status === 401 ? "authentication_error" : "upstream_error", code: err.status || 502 } })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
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
