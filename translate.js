/**
 * translate.js — OpenAI <-> Venice web protocol translation.
 *
 * Venice's `/api/inference/chat/agents/ad-hoc` endpoint speaks a responses-API
 * flavoured dialect (see docs referenced in README), so chat-completions
 * requests are converted here and its SSE events are converted back.
 *
 * Tool support is emulated with an "envelope": the web endpoint rejects OpenAI
 * `tools`, so available tools are described in the system prompt and the model
 * must answer with a single JSON envelope. The wording below is taken from the
 * measured reference design (opencode-venice-web) where noted.
 */
const { randomUUID } = require("crypto");

const approxTokens = (text) => Math.max(1, Math.ceil((text || "").length / 4));

/* ------------------------------------------------------------------ *
 * Reminders (reference wording, measured against real traffic)
 * ------------------------------------------------------------------ */

const TOOL_PROMPT = `You are connected to an external agent that executes tools on the user's computer. These tools ARE called directly by name in \`tool_calls\` (not inside \`execute\`); they are NOT Venice server tools.
Return ONLY one valid JSON object, without markdown fences and without any text outside JSON, with this exact shape:
{"content":"text for the user, or an empty string","status":"continue","tool_calls":[{"name":"exact tool name","arguments":{}}]}
"status" is required and is one of:
- "continue": the request needs more work from you. tool_calls must then contain the next tool call(s).
- "done": the whole request is finished; "content" is your final answer and tool_calls is []. The final answer states the results the user asked for (numbers, names, findings, answers, what changed); "it is done" or "see the file" alone is not an answer.
- "ask": you need a decision or information that only the user can give; "content" is the question and tool_calls is [].
To request a tool, put its name and arguments in tool_calls and STOP; the agent executes it and sends a tool result in the next user message. Never invent tool results. If a task needs the filesystem, call a tool instead of guessing. Never send an empty "content" unless you are calling a tool.
"arguments" is always a JSON object: write file content into it as a properly escaped string (escape line breaks as \\n, escape quotes as \\"). Close every object: each tool call is {"name":...,"arguments":{...}}.
Do not ask the user for permission to do what they already asked for, and do not end a turn by describing what you are about to do: do it now with tool_calls and "status":"continue".
For a script longer than one line, write it to a file first and run the file; do not pass multi-line code to a shell command.
Final-answer style: keep "content" as tight as the task allows. Lead with the result or answer, then only the details the user asked for. No preamble, no restating the task, no narration of the steps you took, no offers of future help. Code and concrete values over prose.`;

const RETRY_REMINDER =
  'your whole reply must be exactly one JSON object with "content", "status" and "tool_calls", nothing outside it. If the task needs the filesystem, a command or the web, put the tool call in tool_calls now instead of guessing.';
const EMPTY_RETRY_REMINDER =
  'your last reply was an empty JSON object with no content. Put the actual answer text in "content" now (or call a tool in tool_calls if you still need one). Never send an empty content unless you are calling a tool.';
const BROKEN_ENVELOPE_REMINDER =
  'your last reply was not valid JSON, so its tool calls could not be executed. Send it again as exactly one valid JSON object: {"content":"...","status":"...","tool_calls":[{"name":"...","arguments":{...}}]}, closing every object and escaping quotes and line breaks inside strings.';
const CONTINUE_REMINDER =
  'your last reply did not finish the request: work is still open and you did not call a tool. ACT NOW: put the tool call(s) for the next step in tool_calls with "status":"continue". Use "status":"done" only when the whole request is finished, and "status":"ask" only for a question the user must answer.';
const NATIVE_CALL_REMINDER =
  'your tools work. Do not use built-in function calling or any native tool-call syntax: the ONLY way to call a tool is the "tool_calls" array of your JSON reply. Ignore any earlier "Tool not found" message and call the tool you need now in tool_calls with "status":"continue".';
const FAILURE_RETRY_REMINDER =
  'the latest tool output shows a failure (an error, a failing test, a missing file or command, or a non-zero exit) that your reply does not handle. Fix it now with tool_calls and "status":"continue", or, if it cannot be fixed, say so plainly with "status":"done".';
const RESULT_REMINDER =
  'the work is done, but your reply does not tell the user the result they asked for. Answer again with "status":"done" and put the concrete results in "content" (the numbers, names, findings or answers, and what changed); saying it is done or naming a file is not enough. Call a tool only if a value is still missing.';
const REMINDER_FIRST_TURN =
  'Reply with exactly one JSON object and nothing else, with "status". If the task needs files, a command or a search, call those tools in tool_calls now with "status":"continue" - do not answer yet.';
const REMINDER_AFTER_TOOL =
  'Reply with exactly one JSON object and nothing else. If more work is needed, call the next tool now with "status":"continue". Only when the whole request is finished answer with "status":"done" and "tool_calls":[]; use "status":"ask" only for a question the user must answer. When done: content is the result first, short and direct - no narration of what you did.';
const EMPTY_MARKER = "(empty reply)";

const invalidCallReminder = (problems, available) =>
  `your last tool call(s) cannot be executed: ${problems.join("; ")}. Send the reply again with complete, valid tool calls. Available tools: ${available.join(", ")}.`;

/* ------------------------------------------------------------------ *
 * OpenAI request -> Venice body
 * ------------------------------------------------------------------ */

function textOfContent(content) {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part.type === "text" && part.text != null) return part.text;
        if (part.type === "image_url") return "[image omitted: vision uploads are not supported by this bridge yet]";
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return String(content);
}

function reasoningMode(req) {
  const effort = (req.reasoning_effort || "").toLowerCase();
  if (["none", "minimal", "disabled", "off", "low"].includes(effort)) return "disabled";
  if (["medium", "auto", "adaptive"].includes(effort)) return "adaptive";
  if (["high", "xhigh", "max", "enabled"].includes(effort)) return "enabled";
  return "disabled";
}

function vMessage(role, text) {
  return {
    id: randomUUID(),
    type: "message",
    status: "completed",
    role,
    content: [{ type: "output_text", text, annotations: [] }],
  };
}

function safeJson(raw) {
  if (raw == null) return {};
  if (typeof raw === "object") return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : { value: parsed };
  } catch (e) {
    return { _raw: String(raw) };
  }
}

/**
 * Build the Venice request body from an OpenAI chat-completions request.
 * Returns { body, expectsTools, toolNames }.
 */
function buildVeniceBody(req) {
  const messages = Array.isArray(req.messages) ? req.messages : [];
  const hasTools = Array.isArray(req.tools) && req.tools.length > 0;

  const systemParts = [];
  const convo = [];
  for (const msg of messages) {
    if (msg.role === "system" || msg.role === "developer") systemParts.push(textOfContent(msg.content));
    else convo.push(msg);
  }

  // Assistant history is re-serialised in envelope form: the model imitates its
  // own previous turns, so a plain-text assistant turn makes it drop the format.
  const out = [];
  for (const msg of convo) {
    if (msg.role === "user") {
      out.push(vMessage("user", textOfContent(msg.content)));
    } else if (msg.role === "assistant") {
      if (hasTools) {
        const calls = (msg.tool_calls || []).map((c) => ({
          id: c.id,
          name: c.function && c.function.name,
          arguments: safeJson(c.function && c.function.arguments),
        }));
        out.push(
          vMessage(
            "assistant",
            JSON.stringify({
              content: textOfContent(msg.content),
              status: calls.length ? "continue" : "done",
              tool_calls: calls,
            })
          )
        );
      } else {
        out.push(vMessage("assistant", textOfContent(msg.content)));
      }
    } else if (msg.role === "tool") {
      out.push(vMessage("user", JSON.stringify({ tool_result: { tool_call_id: msg.tool_call_id || "", content: textOfContent(msg.content) } })));
    }
  }

  let toolChoice = "auto";
  const toolNames = [];
  if (hasTools) {
    const fns = req.tools.filter((t) => t && t.type === "function" && t.function && t.function.name);
    for (const t of fns) toolNames.push(t.function.name);
    const tc = req.tool_choice;
    if (typeof tc === "string") toolChoice = tc === "none" ? "auto" : tc;
    else if (tc && typeof tc === "object" && tc.function) toolChoice = tc.function.name || "auto";
    systemParts.push(`${TOOL_PROMPT}\nTool choice: ${JSON.stringify(toolChoice)}.\nAvailable tools:\n${JSON.stringify(fns.map((t) => t.function))}`);

    // the format reminder rides as its own last user message
    const lastReal = [...messages].reverse().find((m) => m.role !== "system" && m.role !== "developer");
    const afterToolResult = !!lastReal && lastReal.role === "tool";
    out.push(vMessage("user", `(format reminder) ${afterToolResult ? REMINDER_AFTER_TOOL : REMINDER_FIRST_TURN}`));
  }

  if (!out.some((m) => m.role === "user")) {
    out.unshift(vMessage("user", "(continue)"));
  }

  return {
    expectsTools: hasTools,
    toolNames,
    body: {
      modelId: req.__modelId,
      systemPrompt: { instructions: systemParts.join("\n\n") },
      messages: out,
      tools: [],
      clientTools: [],
      reasoningMode: reasoningMode(req),
    },
  };
}

/** The request body for a retry: original conversation + one reminder message. */
function withRetryReminder(request, reminder) {
  const retry = JSON.parse(JSON.stringify(request));
  retry.messages.push(vMessage("user", "(format reminder) " + reminder));
  return retry;
}

/* ------------------------------------------------------------------ *
 * Lenient envelope parsing
 * ------------------------------------------------------------------ */

/** Scan text for balanced JSON object spans (string-aware). */
function* jsonSpans(text) {
  let depth = 0;
  let start = -1;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      if (depth > 0) inStr = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start >= 0) {
          yield { start, end: i + 1, text: text.slice(start, i + 1) };
          start = -1;
        }
      }
    }
  }
  // unclosed object at the end of the text: try to salvage it
  if (start >= 0 && text.slice(start).includes("tool_calls")) {
    yield { start, end: text.length, text: text.slice(start) };
  }
}

/** Escape literal newlines/tabs inside JSON strings (models pretty-print the envelope). */
function escapeRawWhitespace(s) {
  let out = "";
  let inStr = false;
  let esc = false;
  for (const ch of s) {
    if (inStr) {
      if (esc) {
        esc = false;
        out += ch;
      } else if (ch === "\\") {
        esc = true;
        out += ch;
      } else if (ch === '"') {
        inStr = false;
        out += ch;
      } else if (ch === "\n") {
        out += "\\n";
      } else if (ch === "\r") {
        out += "\\r";
      } else if (ch === "\t") {
        out += "\\t";
      } else {
        out += ch;
      }
    } else {
      if (ch === '"') inStr = true;
      out += ch;
    }
  }
  return out;
}

function tryParse(candidates) {
  const repairs = [
    (s) => s,
    (s) => s.replace(/,\s*([}\]])/g, "$1"), // trailing commas
    (s) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " "), // control chars
    (s) => escapeRawWhitespace(s), // pretty-printed strings
    (s) => escapeRawWhitespace(s.replace(/,\s*([}\]])/g, "$1")), // both
  ];
  for (const c of candidates) {
    for (const repair of repairs) {
      try {
        return JSON.parse(repair(c));
      } catch (e) {
        /* next */
      }
    }
  }
  return null;
}

function isEnvelopeShaped(parsed) {
  return (
    parsed &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    ("content" in parsed || "tool_calls" in parsed || "status" in parsed)
  );
}

/**
 * Turn a parsed envelope object into { content, calls, status, problems }.
 * `available` (optional array of tool names) flags unknown tools as problems.
 */
function toEnvelope(parsed, available) {
  let sawCalls = false;
  const calls = [];
  const problems = [];
  if (Array.isArray(parsed.tool_calls)) {
    sawCalls = true;
    for (const c of parsed.tool_calls) {
      const name = (c && (c.name || (c.function && c.function.name))) || "";
      if (!name) continue;
      if (available && available.length && !available.includes(name)) {
        problems.push(`"${name}" is not an available tool`);
        continue;
      }
      let args = c && c.arguments != null ? c.arguments : c && c.function && c.function.arguments;
      if (args == null) args = {};
      if (typeof args !== "object") args = { value: args };
      calls.push({
        id: (c && c.id) || `call_${calls.length}_${randomUUID().slice(0, 8)}`,
        type: "function",
        function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
      });
    }
  }
  const content = typeof parsed.content === "string" ? parsed.content : parsed.content != null ? String(parsed.content) : "";
  const status = parsed.status && ["continue", "done", "ask"].includes(parsed.status) ? parsed.status : calls.length ? "continue" : "done";
  return { content, calls, status, problems, sawCalls };
}

/**
 * Extract the tool envelope from a reply. Models often emit several JSON
 * objects (drafts, native-call attempts, the real envelope), so every balanced
 * object is evaluated and the best envelope wins: the last one carrying
 * tool_calls, else the last envelope-shaped one.
 *
 * Returns a "message" in the reference's shape:
 *   { tool_calls: array|null, content, status, sawEnvelope, brokenEnvelope, problems }
 * tool_calls is null when no calls were made (so callers can test truthiness).
 */
function readEnvelope(text, available) {
  let lastEnv = null;
  let lastWithCalls = null;
  let broken = false;
  for (const span of jsonSpans(text)) {
    const parsed = tryParse([span.text]);
    if (!isEnvelopeShaped(parsed)) {
      if (/"tool_calls"|"status"\s*:\s*"(continue|done|ask)"/.test(span.text)) broken = true;
      continue;
    }
    const env = toEnvelope(parsed, available);
    lastEnv = env;
    if (env.calls.length) lastWithCalls = env;
  }
  const looksLikeEnvelope = /^\s*\{/.test(text) && /"content"|"tool_calls"|"status"/.test(text);
  if (lastWithCalls) return { tool_calls: lastWithCalls.calls, content: lastWithCalls.content, status: lastWithCalls.status, problems: lastWithCalls.problems, sawEnvelope: true, brokenEnvelope: false };
  if (lastEnv) return { tool_calls: lastEnv.calls.length ? lastEnv.calls : null, content: lastEnv.content, status: lastEnv.status, problems: lastEnv.problems, sawEnvelope: true, brokenEnvelope: false };
  if (looksLikeEnvelope) return { tool_calls: null, content: "", status: null, problems: [], sawEnvelope: false, brokenEnvelope: true };
  return { tool_calls: null, content: "", status: null, problems: [], sawEnvelope: false, brokenEnvelope: false };
}

/** Empty reply: no tool calls and nothing but whitespace in content. */
function isEmptyAnswer(message) {
  return !message.tool_calls && !(message.content || "").trim();
}

/**
 * Check forwarded tool calls against the schemas the client declared. A call
 * that names a known tool but omits required arguments (thinking modes make
 * models do this) would otherwise be executed and fail client-side, leaving
 * the model to guess what went wrong. Returns problem strings in the same
 * shape toEnvelope uses for unknown tools.
 */
function validateCallArgs(calls, fns) {
  const problems = [];
  const schemas = new Map((fns || []).map((t) => [t.function.name, t.function.parameters]));
  for (const call of calls || []) {
    const schema = schemas.get(call.function.name);
    if (!schema || typeof schema !== "object") continue; // unknown or schema-less tool: let it through
    let args;
    try {
      args = typeof call.function.arguments === "string" ? safeJson(call.function.arguments || "{}") : call.function.arguments || {};
    } catch (e) {
      args = null;
    }
    if (args == null || typeof args !== "object" || Array.isArray(args)) {
      problems.push(`"${call.function.name}" received malformed JSON arguments`);
      continue;
    }
    const required = Array.isArray(schema.required) ? schema.required : [];
    const missing = required.filter((k) => {
      const v = args[k];
      if (v == null) return true;
      if (typeof v === "string" && !v.trim()) return true;
      if (Array.isArray(v) && !v.length) return true;
      if (typeof v === "object" && !Object.keys(v).length) return true;
      return false;
    });
    if (missing.length) {
      problems.push(`"${call.function.name}" is missing required argument(s): ${missing.join(", ")}`);
    }
  }
  return problems;
}

/**
 * Best-effort cleanup for replies that parsed to no envelope: never let tool
 * markup reach the user. Envelope JSON collapses to its content field,
 * fenced tool blocks and native tool-call syntax are removed.
 */
function sanitizeReplyText(text) {
  let out = "";
  let idx = 0;
  for (const span of jsonSpans(text)) {
    const parsed = tryParse([span.text]);
    if (isEnvelopeShaped(parsed)) {
      out += text.slice(idx, span.start);
      const env = toEnvelope(parsed);
      // models under envelope pressure sometimes state the answer as prose
      // first and then repeat it inside the envelope — keep one copy
      if (env.content && !normWs(out).includes(normWs(env.content))) out += env.content;
      idx = span.end;
    }
  }
  out += text.slice(idx);
  return out
    .replace(/<tool_call[\s\S]*?<\/tool_call>/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const normWs = (s) => (s || "").replace(/\s+/g, " ").trim();

/** Collapse an exact X+sep+X doubling of the whole reply (stream artifact). */
function dedupeDoubledText(text) {
  const s = (text || "").trim();
  if (s.length < 8) return text;
  for (const sep of ["", "\n", "\n\n"]) {
    const half = (s.length - sep.length) / 2;
    if (half <= 0 || !Number.isInteger(half)) continue;
    const a = s.slice(0, half);
    const b = s.slice(half + sep.length);
    if (a === b) return a;
  }
  return text;
}

/** The judge: a second model call deciding whether a reply may end the turn. */
const JUDGE_PROMPT = `You review one turn of an AI coding agent. The agent works for a user and can call tools (shell, read, edit, write, ...). It has just received tool results, and its latest reply calls no tool, so the turn is about to END and control goes back to the user. Decide whether ending here is right. The conversation can be in any language.
Answer with exactly one JSON object and nothing else: {"verdict":"...","reason":"one short sentence"}
verdict is one of:
- "finished": the request is done AND the reply gives the user what they asked to be told: the numbers, names, findings, answers or summary the request asks for (an honest report that something failed or cannot be done also counts). When the request only asks for an action (create, fix, rename, delete, compute something into a file) and does not ask to be told anything, confirming it is enough.
- "missing_result": the work is done, but the reply does not state a result the user asked to be told - it only says the work is done, that tests pass, or where the results were saved, while the request asked to be told the values, names, counts, findings or answers themselves ("tell me ...", or a question such as which, how many, what).
- "needs_user": the agent asks the user a real question: a decision, information or permission that only the user can give and that the request did not already give. A reply that asks nothing is never "needs_user".
- "stopped_early": work the user asked for is still open and the agent could do it now with its tools - for example the reply announces or lists next steps, promises to run, check or fix something, says it will continue, asks permission for something the user already asked for, or claims its tools are unavailable or failing although the tool results shown here worked.
- "ignored_failure": the latest tool output shows a failure (an error, a failing test, a missing file or command, a non-zero exit) that the reply ignores or presents as success.`;

function buildJudgeRequest(body, message, model) {
  const tail = (t, max) => (t.length > max ? "…" + t.slice(-max) : t);
  const messages = body.messages || [];
  const textOf = (m) => (m && m.content && m.content[0] && m.content[0].text) || "";
  const requestMsg = [...messages].reverse().find((m) => m.role === "user" && !textOf(m).startsWith('{"tool_result"'));
  const toolOutputs = messages.filter((m) => m.role === "user" && textOf(m).startsWith('{"tool_result"')).slice(-2);
  const evidence = toolOutputs.length
    ? toolOutputs.map((m, i) => `[${i + 1}] ${tail(textOf(m), 1500)}`).join("\n\n")
    : "(none)";
  const text = [
    `USER REQUEST:\n${tail(textOf(requestMsg).trim(), 3000) || "(none)"}`,
    `LATEST TOOL RESULTS (oldest first):\n${evidence}`,
    `AGENT REPLY (declared status: ${message.status || "none"}):\n${tail((message.content || "").trim(), 3000) || "(empty)"}`,
  ].join("\n\n");
  return {
    modelId: model,
    systemPrompt: { instructions: JUDGE_PROMPT },
    messages: [vMessage("user", text)],
    tools: [],
    clientTools: [],
    reasoningMode: "disabled",
  };
}

function judgeDecision(verdict) {
  if (verdict === "stopped_early") return { retry: true, reason: "judge: stopped early", reminder: CONTINUE_REMINDER };
  if (verdict === "ignored_failure") return { retry: true, reason: "judge: ignored a failed tool output", reminder: FAILURE_RETRY_REMINDER };
  // the retry is another final answer, so it has to be allowed to replace the first
  if (verdict === "missing_result") return { retry: true, reason: "judge: result missing", reminder: RESULT_REMINDER, replaceAnswer: true };
  return { retry: false };
}

/**
 * The last-chance attempt: the envelope contract is dropped entirely. A model
 * that keeps breaking the format (or spinning on Venice's native tools) can
 * still write plain prose — this is what makes an empty reply essentially
 * impossible as long as Venice returns any text at all.
 */
const LAST_CHANCE_PROMPT =
  "IMPORTANT: For this reply only, forget any JSON envelope format and forget every tool. " +
  "Respond in plain prose only. Never output JSON. If you were about to run a command or use a tool, " +
  "say in one sentence what you would run, then still give your best possible answer from what you know.";
const LAST_CHANCE_REMINDER =
  "(format failure) Your previous replies were discarded because they broke the required reply format. " +
  "Answer the user's last message now in plain text only — no JSON, no tool calls, no envelopes. " +
  "Give your best answer with the information you have.";

/** Build the last-chance body: no envelope instructions, no format reminders. */
function withPlainRetry(request) {
  const retry = JSON.parse(JSON.stringify(request));
  let instr = retry.systemPrompt && retry.systemPrompt.instructions ? retry.systemPrompt.instructions : "";
  instr = instr.replace(TOOL_PROMPT, "");
  instr = instr.replace(/\n?Tool choice:[^\n]*/g, "");
  instr = instr.replace(/\n?Available tools:\n[\s\S]*$/, "");
  retry.systemPrompt = { instructions: (instr.trim() + "\n\n" + LAST_CHANCE_PROMPT).trim() };
  retry.messages = (retry.messages || []).filter((m) => !String((m.content && m.content[0] && m.content[0].text) || "").startsWith("(format reminder)"));
  retry.messages.push(vMessage("user", LAST_CHANCE_REMINDER));
  return retry;
}

/** Reminder for a no-tools request that came back empty. */
const PLAIN_EMPTY_REMINDER =
  "(empty reply) Your previous reply contained no text at all. Reply now with a direct answer in plain text.";

module.exports = {
  validateCallArgs,
  buildVeniceBody,
  withRetryReminder,
  withPlainRetry,
  readEnvelope,
  isEmptyAnswer,
  sanitizeReplyText,
  dedupeDoubledText,
  buildJudgeRequest,
  judgeDecision,
  REMINDERS: {
    RETRY_REMINDER,
    EMPTY_RETRY_REMINDER,
    BROKEN_ENVELOPE_REMINDER,
    CONTINUE_REMINDER,
    NATIVE_CALL_REMINDER,
    FAILURE_RETRY_REMINDER,
    RESULT_REMINDER,
    PLAIN_EMPTY_REMINDER,
    EMPTY_MARKER,
  },
  approxTokens,
  textOfContent,
  vMessage,
};
