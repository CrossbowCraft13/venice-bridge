/**
 * test/flow-test.js — offline smoke test of the full chat flow.
 * Stubs the upstream module and runs handleChat through its paths:
 * plain streaming, tool calls, empty-reply retry, prose retry, server loop.
 * Run: node test/flow-test.js
 */
const assert = require("assert");

// Patch the upstream exports BEFORE server.js destructures them.
const upstream = require("../upstream");
const { handleEventPost } = upstream;

/** Build a scripted upstream: each call consumes the next script. */
let currentScript = null;
function stubUpstream(scripts) {
  const calls = [];
  currentScript = { scripts, calls };
  return calls;
}

// server.js destructures runChat once at require time — bind an indirection
// that always dispatches to the CURRENT script.
let abortCount = 0;
upstream.runChat = (win, vBody) => {
  const { scripts, calls } = currentScript || { scripts: [{ events: [] }], calls: [] };
  const script = scripts[Math.min(calls.length, scripts.length - 1)];
  calls.push(vBody);
  return {
    events: (async function* () {
      for (const evt of script.events) {
        if (evt === "__text") {
          // default: emit one content delta with the script's text
          yield { type: "response.output_item.added", output_index: 0, item: { type: "message" } };
          yield { type: "response.output_text.delta", output_index: 0, delta: script.text };
        } else yield evt;
      }
      if (script.slowMs) await new Promise((r) => setTimeout(r, script.slowMs));
    })(),
    abort() {
      abortCount++;
    },
  };
};

// Minimal fakes
const res = (() => {
  const chunks = [];
  return {
    chunks,
    headersSent: false,
    destroyed: false,
    writableEnded: false,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
      this.headersSent = true;
    },
    write(s) {
      chunks.push(s);
    },
    end(b) {
      this.writableEnded = true;
      if (b) this.chunks.push(b);
    },
    on() {},
    body() {
      return chunks.join("");
    },
  };
})();

const win = { isDestroyed: () => false, webContents: { executeJavaScript: async () => ({ ok: true }) } };

const server = new (require("../server").ApiServer)({
  getBridgeWindow: () => win,
  getAuth: async () => ({ signedIn: true, email: "test@test" }),
  getLiveModels: () => [],
  log: () => {},
  requiredKey: null,
});

const TOOLS = [
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a file",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  },
];

function fakeRes() {
  return Object.assign(Object.create(Object.getPrototypeOf(res)), {
    chunks: [],
    headersSent: false,
    destroyed: false,
    writableEnded: false,
    status: null,
    writeHead(s, h) {
      this.status = s;
      this.headers = h;
      this.headersSent = true;
    },
    write(x) {
      this.chunks.push(x);
    },
    end(b) {
      this.writableEnded = true;
      if (b) this.chunks.push(b);
    },
    _handlers: {},
    on(evt, cb) {
      (this._handlers[evt] = this._handlers[evt] || []).push(cb);
    },
    fire(evt, arg) {
      for (const cb of this._handlers[evt] || []) cb(arg);
    },
    body() {
      return this.chunks.join("");
    },
  });
}

function fakeReq(body) {
  // readBody subscribes to data/end; deliver the JSON body then end
  const payload = Buffer.from(JSON.stringify(body));
  return {
    headers: {},
    destroyed: false,
    on(evt, cb) {
      if (evt === "data") setImmediate(() => cb(payload));
      if (evt === "end") setImmediate(cb);
    },
    destroy() {
      this.destroyed = true;
    },
  };
}

function chat(body) {
  const r = fakeRes();
  return server.handleChat(fakeReq(body), r, body).then(
    () => r,
    (e) => e
  );
}

(async () => {
  // 1. plain streaming, no tools: content deltas must stream
  stubUpstream([{ events: ["__text"], text: "hello world" }]);
  let r = await chat({ model: "m", stream: true, messages: [{ role: "user", content: "hi" }] });
  assert(!(r instanceof Error), "plain stream threw: " + r);
  assert(r && r.body().includes('"content":"hello world"'), "delta content missing, got: " + (r && r.body ? r.body().slice(0, 200) : r));
  assert(r.body().includes("[DONE]"), "DONE missing");
  console.log("✓ plain streaming");

  // 2. tool call envelope: must emit tool_calls + finish tool_calls
  stubUpstream([
    {
      events: [
        { type: "response.output_item.added", output_index: 0, item: { type: "message" } },
        { type: "response.output_text.delta", output_index: 0, delta: '{"content":"","status":"continue","tool_calls":[{"id":"c1","name":"read_file","arguments":{"path":"/x"}}]}' },
      ],
    },
  ]);
  r = await chat({ model: "m", stream: true, messages: [{ role: "user", content: "read /x" }], tools: TOOLS });
  assert(!(r instanceof Error), "tool stream threw: " + r);
  assert(r.body().includes('"name":"read_file"'), "tool_calls missing in stream");
  assert(r.body().includes('"finish_reason":"tool_calls"'), "finish tool_calls missing");
  console.log("✓ streaming tool call");

  // 3. empty reply then retry produces envelope with calls (retry improved)
  stubUpstream([
    { events: [{ type: "response.output_item.added", output_index: 0, item: { type: "message" } }, { type: "response.output_text.delta", output_index: 0, delta: "" }] },
    {
      events: [
        { type: "response.output_item.added", output_index: 0, item: { type: "message" } },
        { type: "response.output_text.delta", output_index: 0, delta: '{"content":"found it","status":"done","tool_calls":[]}' },
      ],
    },
  ]);
  r = await chat({ model: "m", messages: [{ role: "user", content: "hi" }], tools: TOOLS });
  assert(!(r instanceof Error), "empty-retry threw: " + r);
  const parsed = JSON.parse(r.body());
  assert.equal(parsed.choices[0].message.content, "found it", "retry result not used");
  console.log("✓ empty-reply retry");

  // 4. server tool loop: abort + retry with reminder, retry still loops but
  //    the last retry runs to the end and delivers its text
  stubUpstream([
    {
      events: [
        { type: "response.output_item.added", output_index: 0, item: { type: "veniceai:tool_call_generation", id: "s1" } },
        { type: "response.output_item.added", output_index: 1, item: { type: "veniceai:tool_call_generation", id: "s2" } },
        { type: "response.output_item.added", output_index: 2, item: { type: "veniceai:tool_call_generation", id: "s3" } },
        { type: "response.output_item.added", output_index: 3, item: { type: "veniceai:tool_call_generation", id: "s4" } },
        { type: "response.output_text.delta", output_index: 0, delta: "looping" },
      ],
    },
    {
      events: [
        { type: "response.output_item.added", output_index: 0, item: { type: "message" } },
        { type: "response.output_text.delta", output_index: 0, delta: '{"content":"recovered answer","status":"done","tool_calls":[]}' },
      ],
    },
  ]);
  r = await chat({ model: "m", messages: [{ role: "user", content: "hi" }], tools: TOOLS });
  assert(!(r instanceof Error), "server-loop threw: " + r);
  assert(JSON.parse(r.body()).choices[0].message.content.includes("recovered"), "loop recovery not used");
  console.log("✓ server loop abort + retry");

  // 5. prose reply on first turn: retried, but a no-better retry keeps the first
  stubUpstream([
    { events: ["__text"], text: "I could read the file if you want." },
    { events: ["__text"], text: "the file says hi" },
  ]);
  r = await chat({ model: "m", messages: [{ role: "user", content: "read /x" }], tools: TOOLS });
  assert(!(r instanceof Error), "prose retry threw: " + r);
  const kept = JSON.parse(r.body()).choices[0].message.content;
  // prose is treated as a format failure; after retries the last-chance
  // plain attempt supplies the final text — never empty, never a marker
  assert(kept && kept.length > 0 && !kept.includes("(empty reply)"), "final reply not plain text, got: " + JSON.stringify(kept));
  // ...and when the retry IS better (envelope-compliant), it replaces
  stubUpstream([
    { events: ["__text"], text: "I could read the file if you want." },
    {
      events: [
        { type: "response.output_item.added", output_index: 0, item: { type: "message" } },
        { type: "response.output_text.delta", output_index: 0, delta: '{"content":"file contents here","status":"done","tool_calls":[]}' },
      ],
    },
  ]);
  r = await chat({ model: "m", messages: [{ role: "user", content: "read /x" }], tools: TOOLS });
  assert(!(r instanceof Error), "prose retry v2 threw: " + r);
  assert(JSON.parse(r.body()).choices[0].message.content.includes("file contents"), "better retry not used");
  console.log("✓ prose retry");

  // 6. tool result turn: prose answer accepted without retry, judge approves
  stubUpstream([{ events: ["__text"], text: "The file contains: milk." }]);
  r = await chat({
    model: "m",
    messages: [
      { role: "user", content: "read /x" },
      { role: "assistant", tool_calls: [{ id: "c9", type: "function", function: { name: "read_file", arguments: "{\"path\":\"/x\"}" } }] },
      { role: "tool", tool_call_id: "c9", content: "milk" },
    ],
    tools: TOOLS,
  });
  assert(!(r instanceof Error), "after-tool turn threw: " + r);
  console.log("✓ after-tool-result turn");

  // 7. reasoning model: reasoning deltas separate from content
  stubUpstream([
    {
      events: [
        { type: "response.output_item.added", output_index: 0, item: { type: "reasoning" } },
        { type: "response.output_item.added", output_index: 1, item: { type: "message" } },
        { type: "response.output_text.delta", output_index: 0, delta: "thinking" },
        { type: "response.output_text.delta", output_index: 1, delta: "the answer" },
      ],
    },
  ]);
  r = await chat({ model: "m", messages: [{ role: "user", content: "hi" }] });
  assert(!(r instanceof Error), "reasoning threw: " + r);
  const p2 = JSON.parse(r.body());
  assert.equal(p2.choices[0].message.reasoning_content, "thinking");
  assert.equal(p2.choices[0].message.content, "the answer");
  console.log("✓ reasoning separation");

  // 8. event correlation still works
  assert.equal(handleEventPost("nope", "{}\n"), false);
  console.log("✓ event post for unknown job");

  // 9. model invents a tool: partial invalid names are dropped, valid kept
  stubUpstream([
    {
      events: [
        { type: "response.output_item.added", output_index: 0, item: { type: "message" } },
        { type: "response.output_text.delta", output_index: 0, delta: '{"content":"checking","status":"continue","tool_calls":[{"id":"c1","name":"read_file","arguments":{"path":"/x"}},{"id":"c2","name":"view_media","arguments":{}}]}' },
      ],
    },
  ]);
  r = await chat({ model: "m", messages: [{ role: "user", content: "read /x" }], tools: TOOLS });
  assert(!(r instanceof Error), "partial-invalid threw: " + r);
  const part = JSON.parse(r.body());
  assert.equal(part.choices[0].finish_reason, "tool_calls");
  assert.equal(part.choices[0].message.tool_calls.length, 1, "invalid call not dropped");
  assert.equal(part.choices[0].message.tool_calls[0].function.name, "read_file");
  console.log("✓ invalid tool call dropped, valid kept");

  // 9b. tool call with EMPTY required args: retried with a pointed reminder,
  // the corrected reply is forwarded instead of the broken one
  stubUpstream([
    {
      events: [
        { type: "response.output_item.added", output_index: 0, item: { type: "message" } },
        { type: "response.output_text.delta", output_index: 0, delta: '{"content":"checking","status":"continue","tool_calls":[{"id":"c1","name":"read_file","arguments":{}}]}' },
      ],
    },
    {
      events: [
        { type: "response.output_item.added", output_index: 0, item: { type: "message" } },
        { type: "response.output_text.delta", output_index: 0, delta: '{"content":"","status":"continue","tool_calls":[{"id":"c2","name":"read_file","arguments":{"path":"/x"}}]}' },
      ],
    },
  ]);
  r = await chat({ model: "m", stream: true, messages: [{ role: "user", content: "read /x" }], tools: TOOLS });
  assert(!(r instanceof Error), "empty-args retry threw: " + r);
  const toolChunk = r.body().split("\n").filter((l) => l.includes('"tool_calls":[') && l.includes('"function"')).pop();
  const fixed = JSON.parse(toolChunk.replace(/^data: /, ""));
  assert.equal(JSON.parse(fixed.choices[0].delta.tool_calls[0].function.arguments).path, "/x", "empty-args call was forwarded unchanged");
  console.log("✓ empty-args tool call retried to valid arguments");

  // 10. model invents ONLY bogus tools: degrade to a text reply, not empty calls
  stubUpstream([
    {
      events: [
        { type: "response.output_item.added", output_index: 0, item: { type: "message" } },
        { type: "response.output_text.delta", output_index: 0, delta: '{"content":"","status":"continue","tool_calls":[{"id":"c1","name":"view_media","arguments":{}}]}' },
      ],
    },
    { events: ["__text"], text: "still calling view_media" },
    { events: ["__text"], text: "still calling view_media 2" },
  ]);
  r = await chat({ model: "m", messages: [{ role: "user", content: "do a thing" }], tools: TOOLS });
  assert(!(r instanceof Error), "all-invalid threw: " + r);
  const all = JSON.parse(r.body());
  assert.equal(all.choices[0].finish_reason, "stop", "expected stop, got: " + JSON.stringify(all.choices[0]));
  assert(all.choices[0].message.content.includes("not available"), "degrade note missing: " + all.choices[0].message.content);
  console.log("✓ all-invalid calls degrade to text");

  // 11. every envelope attempt spins and aborts: last-chance plain attempt recovers
  const spinScript = {
    events: [
      { type: "response.output_item.added", output_index: 0, item: { type: "veniceai:tool_call_generation", id: "n1" } },
      { type: "response.output_item.added", output_index: 1, item: { type: "veniceai:tool_call_generation", id: "n2" } },
      { type: "response.output_item.added", output_index: 2, item: { type: "veniceai:tool_call_generation", id: "n3" } },
      { type: "response.output_item.added", output_index: 3, item: { type: "veniceai:tool_call_generation", id: "n4" } },
    ],
  };
  stubUpstream([
    spinScript, spinScript, spinScript, // initial + 2 spin retries
    { events: ["__text"], text: "I wanted to run the deploy command, but here is my best answer: it is done." }, // last chance
  ]);
  r = await chat({ model: "m", messages: [{ role: "user", content: "deploy" }], tools: TOOLS });
  assert(!(r instanceof Error), "spin-out threw: " + r);
  const spun = JSON.parse(r.body());
  assert.equal(spun.choices[0].finish_reason, "stop", "spin-out should end as text");
  assert(spun.choices[0].message.content.includes("best answer"), "last-chance text missing: " + JSON.stringify(spun.choices[0].message.content));
  assert(!spun.choices[0].message.content.includes("(empty reply)"), "marker leaked to client");
  console.log("✓ spin-out recovered by last-chance plain attempt");

  // 12. last-chance model answers in envelope habit anyway: content salvaged
  stubUpstream([
    spinScript, spinScript, spinScript,
    {
      events: [
        { type: "response.output_item.added", output_index: 0, item: { type: "message" } },
        { type: "response.output_text.delta", output_index: 0, delta: '{"content":"the deploy succeeded","status":"done","tool_calls":[]}' },
      ],
    },
  ]);
  r = await chat({ model: "m", messages: [{ role: "user", content: "deploy" }], tools: TOOLS });
  assert(!(r instanceof Error), "salvage threw: " + r);
  assert(JSON.parse(r.body()).choices[0].message.content.includes("deploy succeeded"), "envelope content not salvaged");
  console.log("✓ last-chance envelope habit salvaged as content");

  // 13. no-tools request comes back empty: plain retry answers
  stubUpstream([
    { events: [{ type: "response.output_item.added", output_index: 0, item: { type: "message" } }, { type: "response.output_text.delta", output_index: 0, delta: "" }] },
    { events: ["__text"], text: "Here is the direct answer you asked for." },
  ]);
  r = await chat({ model: "m", messages: [{ role: "user", content: "hello" }] });
  assert(!(r instanceof Error), "no-tools empty threw: " + r);
  assert(JSON.parse(r.body()).choices[0].message.content.includes("direct answer"), "no-tools retry result missing");
  console.log("✓ no-tools empty reply retried in plain mode");

  // 14. client disconnect mid-generation aborts the upstream job
  const beforeAborts = abortCount;
  stubUpstream([
    {
      events: [
        { type: "response.output_item.added", output_index: 0, item: { type: "message" } },
        { type: "response.output_text.delta", output_index: 0, delta: "partial" },
      ],
      slowMs: 8000,
    },
  ]);
  const dcRes = fakeRes();
  const p14 = server.handleChat(fakeReq({ model: "m", stream: true, messages: [{ role: "user", content: "hi" }] }), dcRes, { model: "m", stream: true, messages: [{ role: "user", content: "hi" }] }).then(() => "done", (e) => e);
  await new Promise((r) => setTimeout(r, 300));
  dcRes.fire("close"); // client hangs up mid-generation
  await p14;
  assert(abortCount > beforeAborts, "upstream job not aborted on client disconnect");
  console.log("✓ client disconnect aborts upstream job");

  // 15. long buffered generation sends SSE keepalives
  stubUpstream([
    {
      events: [
        { type: "response.output_item.added", output_index: 0, item: { type: "message" } },
        { type: "response.output_text.delta", output_index: 0, delta: '{"content":"slow answer","status":"continue","tool_calls":[{"id":"c1","name":"read_file","arguments":{"path":"/x"}}]}' },
      ],
      slowMs: 7000,
    },
  ]);
  r = await chat({ model: "m", stream: true, messages: [{ role: "user", content: "read /x" }], tools: TOOLS });
  assert(!(r instanceof Error), "keepalive stream threw: " + r);
  assert(r.body().includes(": keepalive"), "no SSE keepalive sent during long generation");
  console.log("✓ SSE keepalive during long generation");

  // 16. tiny turn budget: no runaway turns, marker fallback, no hang
  process.env.VENICE_BRIDGE_MAX_TURN_MS = "5";
  stubUpstream([spinScript, spinScript, spinScript, spinScript, spinScript]);
  r = await chat({ model: "m", messages: [{ role: "user", content: "deploy" }], tools: TOOLS });
  assert(!(r instanceof Error), "budget turn threw: " + r);
  const bud = JSON.parse(r.body());
  assert(bud.choices[0].message.content && bud.choices[0].message.content.length > 0, "budget turn empty");
  delete process.env.VENICE_BRIDGE_MAX_TURN_MS;
  console.log("✓ turn budget respected, no runaway");

  // 17. upstream hard-fail mid-turn: the SSE stream must still end with a
  // finish_reason chunk (clients like opencode hard-fail otherwise) and carry
  // the error as visible content
  stubUpstream([
    {
      events: [
        { type: "response.output_item.added", output_index: 0, item: { type: "message" } },
        { type: "response.failed" },
      ],
    },
  ]);
  r = await chat({ model: "m", stream: true, messages: [{ role: "user", content: "hello" }] });
  assert(!(r instanceof Error), "upstream-fail turn threw: " + r);
  const errBody = r.body();
  assert(errBody.includes("finish_reason\":\"stop\""), "error stream missing finish_reason stop chunk");
  assert(errBody.includes("⚠"), "error message not carried as content");
  assert(errBody.includes("[DONE]"), "error stream missing [DONE]");
  console.log("✓ upstream failure stream ends with finish_reason + error content");

  // 18. doubled answer: the model (or a stream artifact) repeats the whole
  // reply verbatim — the user must see it once
  const ans18 = "Here is the honest read of the project. It is a maker pipeline stuck on device check.";
  stubUpstream([
    { events: ["__text"], text: ans18 + ans18 },
    { events: ["__text"], text: ans18 + ans18 },
    { events: ["__text"], text: ans18 + ans18 },
    { events: ["__text"], text: ans18 + ans18 },
  ]);
  r = await chat({ model: "m", messages: [{ role: "user", content: "status" }], tools: TOOLS });
  assert(!(r instanceof Error), "doubled turn threw: " + r);
  const dbl = JSON.parse(r.body());
  assert(dbl.choices[0].message.content === ans18, "doubled answer not collapsed: " + JSON.stringify(dbl.choices[0].message.content).slice(0, 120));
  console.log("✓ doubled answer collapses to a single copy");

  console.log("\nALL FLOW TESTS PASSED");
  process.exit(0);
})().catch((e) => {
  console.error("FLOW TEST FAILED:", e);
  process.exit(1);
});
