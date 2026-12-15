/* chat.js — renderer for the built-in opencode chat. */
const log = document.getElementById("log");
const input = document.getElementById("input");
const sendBtn = document.getElementById("send");
const stopBtn = document.getElementById("stop");
const newBtn = document.getElementById("newChat");
const modelSel = document.getElementById("model");
const dot = document.getElementById("dot");

let busy = false;
let agentEl = null; // current streaming assistant bubble
let firstAgentChunk = true;

function setBusy(b) {
  busy = b;
  sendBtn.disabled = b;
  stopBtn.hidden = !b;
  dot.className = "dot" + (b ? " busy" : " ok");
}

function scroll() {
  log.scrollTop = log.scrollHeight;
}

function addUser(text) {
  const el = document.createElement("div");
  el.className = "msg user";
  el.textContent = text;
  log.appendChild(el);
  scroll();
}

function newAgentBubble() {
  agentEl = document.createElement("div");
  agentEl.className = "msg agent";
  log.appendChild(agentEl);
  firstAgentChunk = true;
  scroll();
}

function agentAppend(text) {
  if (!agentEl) newAgentBubble();
  agentEl.textContent += text;
  scroll();
}

function addLine(cls, text) {
  agentEl = null;
  const el = document.createElement("div");
  el.className = cls;
  el.textContent = text.trim();
  log.appendChild(el);
  scroll();
}

/* opencode streams the agent's reply on stdout; tool activity arrives on
 * stderr. Route each chunk to the right element. */
function handleChunk(p) {
  if (p.kind === "tool") addLine("tool", "⚙ " + p.text);
  else if (p.kind === "err") addLine("err", p.text || JSON.stringify(p));
  else {
    for (const line of (p.text || "").split("\n")) {
      if (!line.trim()) continue;
      if (firstAgentChunk) { agentAppend(""); firstAgentChunk = false; }
      agentAppend(line + "\n");
    }
  }
  scroll();
}

async function send() {
  const text = input.value.trim();
  if (!text || busy) return;
  input.value = "";
  addUser(text);
  setBusy(true);
  firstAgentChunk = true;
  agentEl = null;
  const r = await window.bridgeApi.chatSend(text, modelSel.value);
  if (!r.ok) {
    addLine("err", r.error);
    setBusy(false);
  }
}

window.bridgeApi.onChatChunk(handleChunk);
window.bridgeApi.onChatErr((p) => addLine("err", p.text));
window.bridgeApi.onChatDone((p) => {
  if (!p.code) {
    if (agentEl && !agentEl.textContent.trim()) addLine("tool", "(the agent returned an empty reply)");
  } else {
    addLine("err", `opencode exited with code ${p.code} — see the app dashboard log`);
  }
  agentEl = null;
  setBusy(false);
  input.focus();
});

sendBtn.onclick = send;
stopBtn.onclick = () => window.bridgeApi.chatStop();
newBtn.onclick = async () => {
  const r = await window.bridgeApi.chatNew();
  if (r.ok) {
    log.innerHTML = "";
    addLine("tool", "— new conversation —");
  }
};
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    send();
  }
});

(async () => {
  const models = await window.bridgeApi.chatModels();
  for (const id of models) {
    const o = document.createElement("option");
    o.value = id;
    o.textContent = id;
    modelSel.appendChild(o);
  }
  addLine("tool", "— chat ready: the agent runs with tools (files, commands, edits) and talks to Venice through this bridge —");
  setBusy(false);
  input.focus();
})();
