/**
 * translate.js — OpenAI <-> Venice web protocol translation.
 *
 * Venice's `/api/inference/chat/agents/ad-hoc` endpoint speaks a responses-API
 * flavoured dialect (see docs referenced in README), so chat-completions
 * requests are converted here and its SSE events are converted back.
 *
 * Tool support is emulated with an "envelope": the web endpoint rejects OpenAI
 * `tools`, so available tools are described in the prompt and the model is told
 * to answer with a JSON envelope carrying tool calls. Parsed calls are emitted
 * as real OpenAI tool_calls.
 */
const { randomUUID } = require("crypto");

const approxTokens = (text) => Math.max(1, Math.ceil((text || "").length / 4));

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
  if (["high", "max", "enabled"].includes(effort)) return "enabled";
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

/** Serialize assistant history as envelopes so the model imitates its own format. */
function asstEnvelope(msg) {
  const calls = (msg.tool_calls || []).map((c, i) => {
    let args = {};
    try {
      args = JSON.parse(c.function && c.function.arguments || "{}");
    } catch (e) {
      args = { _raw: (c.function && c.function.arguments) || "" };
    }
    return { id: c.id || `call_${i}`, name: c.function && c.function.name, arguments: args };
  });
  return JSON.stringify({
    content: textOfContent(msg.content) || "",
    status: calls.length ? "continue" : "done",
    tool_calls: calls,
  });
}

function toolResultText(msg) {
  return JSON.stringify({
    tool_result: {
      tool_call_id: msg.tool_call_id || "",
      content: textOfContent(msg.content),
    },
  });
}

function toolInstructions(tools) {
  const lines = tools
    .filter((t) => t && t.type === "function" && t.function)
    .map((t) => {
      const f = t.function;
      return `- ${f.name}: ${f.description || ""}\n  parameters: ${JSON.stringify(f.parameters || { type: "object", properties: {} })}`;
    });
  return [
    "",
    "# Tool use protocol",
    "You have tools available. They ARE called directly by the surrounding agent, which executes them and sends results back.",
    "Every reply MUST be a single JSON envelope as your ENTIRE message, with no other text:",
    '{"content": "text for the user", "status": "continue" | "done" | "ask", "tool_calls": [{"id": "unique_id", "name": "tool_name", "arguments": {}}]}',
    '- status "continue": you need a tool result to proceed; "tool_calls" must list the calls to run.',
    '- status "done": the work is finished; "content" must state the actual result, not just that you finished.',
    '- status "ask": only the user can answer.',
    '- If no tool is needed, use {"content": "...", "status": "done", "tool_calls": []}.',
    "Never invent tools. Available tools:",
    ...lines,
    "",
  ].join("\n");
}

/**
 * Build the Venice request body from an OpenAI chat-completions request.
 * Returns { body, expectsTools }.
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

  const out = [];
  for (const msg of convo) {
    if (msg.role === "user") out.push(vMessage("user", textOfContent(msg.content)));
    else if (msg.role === "assistant") out.push(vMessage("assistant", hasTools ? asstEnvelope(msg) : textOfContent(msg.content)));
    else if (msg.role === "tool") out.push(vMessage("user", toolResultText(msg)));
  }

  if (hasTools) {
    // the full contract rides in the system prompt (models weigh it more than
    // user-message reminders when a client's own tool instructions compete)
    systemParts.push(toolInstructions(req.tools));
    const last = out.length ? out[out.length - 1] : null;
    const shortReminder = '(tools) Remember: reply ONLY with the JSON envelope {"content", "status": "continue"|"done"|"ask", "tool_calls"} from your instructions. These tools ARE called directly by the agent.';
    if (last && last.role === "user") {
      last.content[0].text += "\n" + shortReminder;
    } else {
      out.push(vMessage("user", shortReminder));
    }
  }

  return {
    expectsTools: hasTools,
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

/* ------------------------------------------------------------------ *
 * Lenient envelope parsing (see README: models don't always comply)
 * ------------------------------------------------------------------ */

/** Scan text for balanced top-level JSON objects (string-aware). */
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

function toEnvelope(parsed) {
  const calls = Array.isArray(parsed.tool_calls)
    ? parsed.tool_calls
        .filter((c) => c && (c.name || (c.function && c.function.name)))
        .map((c, i) => ({
          id: c.id || `call_${i}_${randomUUID().slice(0, 8)}`,
          type: "function",
          function: {
            name: c.name || (c.function && c.function.name),
            arguments:
              typeof c.arguments === "string"
                ? c.arguments
                : JSON.stringify(c.arguments != null ? c.arguments : (c.function && c.function.arguments) || {}),
          },
        }))
    : [];
  const content = typeof parsed.content === "string" ? parsed.content : parsed.content != null ? String(parsed.content) : "";
  return { content, calls, status: parsed.status || (calls.length ? "continue" : "done") };
}

/**
 * Extract the tool envelope from a reply. Models often emit several JSON
 * objects (drafts, native-call attempts, the real envelope), so every balanced
 * object is evaluated and the best envelope wins: the last one carrying
 * tool_calls, else the last envelope-shaped one.
 *
 * Returns { ok: true, content, calls, status } or { ok: false, text } when no
 * envelope was found (text is then the raw reply).
 */
function extractEnvelope(text) {
  let lastEnv = null;
  let lastWithCalls = null;
  for (const span of jsonSpans(text)) {
    const parsed = tryParse([span.text]);
    if (!isEnvelopeShaped(parsed)) continue;
    const env = toEnvelope(parsed);
    lastEnv = env;
    if (env.calls.length) lastWithCalls = env;
  }
  if (lastWithCalls) return { ok: true, ...lastWithCalls };
  if (lastEnv) return { ok: true, ...lastEnv };
  return { ok: false, text };
}

/**
 * Best-effort cleanup for replies that parsed to no envelope: never let tool
 * markup reach the user. Envelope JSON collapses to its content field,
 * fenced blocks and native tool-call syntax are removed.
 */
function sanitizeReplyText(text) {
  let out = "";
  let idx = 0;
  for (const span of jsonSpans(text)) {
    const parsed = tryParse([span.text]);
    if (isEnvelopeShaped(parsed)) {
      out += text.slice(idx, span.start);
      const env = toEnvelope(parsed);
      if (env.content) out += env.content;
      idx = span.end;
    }
  }
  out += text.slice(idx);
  return out
    .replace(/<tool_call[\s\S]*?<\/tool_call>/gi, "")
    .replace(/```(?:json|tool|function)?\s*\n?[\s\S]*?"tool_calls"[\s\S]*?```/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/* ------------------------------------------------------------------ *
 * Venice SSE -> event normalization helpers
 * ------------------------------------------------------------------ */

module.exports = { buildVeniceBody, extractEnvelope, sanitizeReplyText, approxTokens, textOfContent, vMessage };
