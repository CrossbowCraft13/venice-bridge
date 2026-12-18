/* chat.js — renderer for the built-in opencode chat: projects → chats →
 * one streaming thread each, DeepAI Code style. */
const log = document.getElementById("threadInner");
const thread = document.getElementById("thread");
const empty = document.getElementById("empty");
const input = document.getElementById("input");
const sendBtn = document.getElementById("send");
const stopBtn = document.getElementById("stop");
const modelSel = document.getElementById("model");
const dot = document.getElementById("dot");
const chatsEl = document.getElementById("chats");
const threadTitle = document.getElementById("threadTitle");
const threadDir = document.getElementById("threadDir");
const projectName = document.getElementById("projectName");
const projectBtn = document.getElementById("projectBtn");
const projectMenu = document.getElementById("projectMenu");
const projectForm = document.getElementById("projectForm");
const newChatBtn = document.getElementById("newChatBtn");
const thinkingSel = document.getElementById("thinking");
const modeSel = document.getElementById("mode");
const attachBtn = document.getElementById("attach");
const fileChips = document.getElementById("fileChips");
const collapseBtn = document.getElementById("collapseBtn");
const activityRow = document.getElementById("activityRow");
const activityText = document.getElementById("activityText");

let store = null; // { activeProjectId, projects: [{ id, name, dir, activeChatId, chats }] }
let busy = false;
let streaming = null; // chatId currently receiving streamed output
let hist = {}; // chatId -> [{ role, text }], persisted in localStorage

/* ---------- history persistence ---------- */

function histKey(id) {
  return "vbhist:" + id;
}
function loadHist(id) {
  if (!hist[id]) {
    try { hist[id] = JSON.parse(localStorage.getItem(histKey(id)) || "[]"); } catch (e) { hist[id] = []; }
  }
  return hist[id];
}
function saveHist(id) {
  try {
    const h = loadHist(id);
    localStorage.setItem(histKey(id), JSON.stringify(h.slice(-600)));
  } catch (e) {}
}
function dropHist(id) {
  delete hist[id];
  try { localStorage.removeItem(histKey(id)); } catch (e) {}
}

/* ---------- markdown for agent replies ---------- */

function esc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function mdInline(s) {
  s = esc(s);
  s = s.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
  s = s.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  return s;
}
function mdToHtml(src) {
  // split on fenced code blocks: [text, lang, code, text, ...]
  const parts = String(src).split(/```(?:\w*\n)?([\s\S]*?)```/g);
  let out = "";
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 0) out += mdBlock(parts[i]);
    else out += `<pre>${parts[i].replace(/\n$/, "")}</pre>`;
  }
  return out;
}

function mdBlock(s) {
  let out = "";
  let list = null;
  const closeList = () => {
    if (!list) return;
    out += list === "ul" ? "</ul>" : "</ol>";
    list = null;
  };
  for (const raw of String(s).split("\n")) {
    const h = raw.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (h) {
      closeList();
      const lvl = Math.min(h[1].length + 2, 6);
      out += `<h${lvl} class="md-h">${mdInline(h[2])}</h${lvl}>`;
      continue;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(raw)) {
      closeList();
      out += '<hr class="md-hr">';
      continue;
    }
    const ul = raw.match(/^\s*[-*+]\s+(.*)$/);
    const ol = raw.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ul || ol) {
      const want = ul ? "ul" : "ol";
      if (list !== want) {
        closeList();
        out += want === "ul" ? "<ul>" : "<ol>";
        list = want;
      }
      out += `<li>${mdInline((ul || ol)[1])}</li>`;
      continue;
    }
    closeList();
    out += mdInline(raw) + "\n";
  }
  closeList();
  return out;
}

/* ---------- helpers ---------- */

function project() {
  return store ? store.projects.find((p) => p.id === store.activeProjectId) : null;
}
function activeChat() {
  const p = project();
  return p ? p.chats.find((c) => c.id === p.activeChatId) : null;
}
function scrollBottom() {
  thread.scrollTop = thread.scrollHeight;
}
function setBusy(b) {
  busy = b;
  sendBtn.disabled = b || !input.value.trim();
  stopBtn.hidden = !b;
  dot.className = "dot" + (b ? " busy" : "");
}

/* ---------- rendering ---------- */

function renderMessages() {
  const chat = activeChat();
  log.innerHTML = "";
  const items = chat ? loadHist(chat.id) : [];
  empty.style.display = items.length ? "none" : "flex";
  thread.style.display = items.length ? "block" : "none";
  for (const m of items) appendDom(m.role, m.text, m);
  threadTitle.textContent = chat ? chat.title : "";
  threadDir.textContent = project() ? project().dir : "";
  updateActivityRow();
  scrollBottom();
}

function appendDom(role, text, entry) {
  if (role === "tool") {
    // concealed tool activity: a small pill, expanding to the steps if recorded
    const el = document.createElement("div");
    el.className = "tool-pill";
    el.textContent = text;
    log.appendChild(el);
    if (entry && entry.detail && entry.detail.length) {
      const detail = document.createElement("div");
      detail.className = "tool-detail";
      detail.hidden = true;
      detail.textContent = entry.detail.join("\n");
      el.title = "show steps";
      el.onclick = () => { detail.hidden = !detail.hidden; };
      log.appendChild(detail);
    }
    empty.style.display = "none";
    thread.style.display = "block";
    return el;
  }
  const el = document.createElement("div");
  el.className = "msg " + role;
  if (role === "agent") el.innerHTML = mdToHtml(text);
  else el.textContent = text;
  log.appendChild(el);
  empty.style.display = "none";
  thread.style.display = "block";
  return el;
}

function appendToChat(chatId, role, text, extra) {
  const h = loadHist(chatId);
  h.push(Object.assign({ role, text }, extra || {}));
  saveHist(chatId);
  if (activeChat() && activeChat().id === chatId) {
    const el = appendDom(role, text, extra);
    scrollBottom();
    return el;
  }
  return null;
}

function renderSidebar() {
  chatsEl.innerHTML = "";
  const p = project();
  projectName.textContent = p ? p.name : "no project";
  if (!p) return;
  for (const c of p.chats) {
    const b = document.createElement("button");
    b.className = "chat-row" + (c.id === p.activeChatId ? " selected" : "");
    const t = document.createElement("span");
    t.className = "ctitle";
    t.textContent = c.title || "New chat";
    b.appendChild(t);
    const del = document.createElement("span");
    del.className = "del";
    del.textContent = "✕";
    del.title = "delete chat";
    del.onclick = async (e) => {
      e.stopPropagation();
      if (busy && streaming === c.id) return;
      const r = await window.bridgeApi.deleteChat(p.id, c.id);
      if (!r.ok) alert(r.error);
      if (streaming === c.id) streaming = null;
    };
    b.appendChild(del);
    b.onclick = async () => {
      if (c.id === p.activeChatId) return;
      await window.bridgeApi.selectChat(p.id, c.id);
      renderMessages();
    };
    chatsEl.appendChild(b);
  }
}

function renderProjectMenu() {
  projectMenu.innerHTML = "";
  for (const p of store.projects) {
    const row = document.createElement("button");
    row.className = "pm-row" + (p.id === store.activeProjectId ? " active" : "");
    const col = document.createElement("span");
    col.style.cssText = "flex:1;min-width:0;display:flex;flex-direction:column;";
    const nm = document.createElement("span");
    nm.textContent = p.name;
    const dr = document.createElement("span");
    dr.className = "pdir";
    dr.textContent = p.dir;
    col.appendChild(nm);
    col.appendChild(dr);
    row.appendChild(col);
    const del = document.createElement("span");
    del.className = "del";
    del.textContent = "✕";
    del.title = "delete project";
    del.onclick = async (e) => {
      e.stopPropagation();
      if (busy && project() && project().id === p.id) return;
      const r = await window.bridgeApi.deleteProject(p.id);
      if (!r.ok) alert(r.error);
    };
    row.appendChild(del);
    row.onclick = async () => {
      closeMenus();
      await window.bridgeApi.selectChat(p.id, null);
    };
    projectMenu.appendChild(row);
  }
  const sep = document.createElement("div");
  sep.className = "pm-sep";
  projectMenu.appendChild(sep);
  const add = document.createElement("button");
  add.className = "pm-row pm-new";
  add.textContent = "＋ New project";
  add.onclick = (e) => {
    e.stopPropagation();
    projectMenu.classList.remove("open");
    projectForm.classList.add("open");
    document.getElementById("pfName").focus();
  };
  projectMenu.appendChild(add);
}

function closeMenus() {
  projectMenu.classList.remove("open");
  projectForm.classList.remove("open");
}

/* ---------- streaming ---------- */

// tool activity is concealed: aggregated per streaming chat, shown only as a
// one-line synopsis while running, collapsed into a pill in history afterwards
let activity = {}; // chatId -> { lines: [], latest }

function synopsis(line) {
  return String(line).replace(/^→\s*/, "").replace(/\s+$/, "").slice(0, 90);
}

function updateActivityRow() {
  const c = activeChat();
  const a = streaming && c && c.id === streaming ? activity[streaming] : null;
  if (!a || !a.lines.length) {
    activityRow.hidden = true;
    return;
  }
  activityText.textContent = synopsis(a.latest) + (a.lines.length > 1 ? `  ·  ${a.lines.length} steps` : "");
  activityRow.hidden = false;
}

function streamingTarget(p) {
  // chunks arriving for a chat other than the visible one still get stored
  const chatId = (p && p.chatId) || streaming;
  if (!chatId) return null;
  // streamed text chunks are the agent speaking; tool/err keep their role
  const role = p.kind === "text" ? "agent" : p.kind;
  if (role === "tool") {
    const a = activity[chatId] || (activity[chatId] = { lines: [], latest: "" });
    a.lines.push(String(p.text));
    a.latest = String(p.text);
    updateActivityRow();
    if (activeChat() && activeChat().id === chatId) scrollBottom();
    return null;
  }
  if (role === "agent") {
    // coalesce consecutive agent chunks into one continuous reply
    const h = loadHist(chatId);
    const last = h[h.length - 1];
    if (last && last.role === "agent") {
      last.text += p.text;
      saveHist(chatId);
      if (activeChat() && activeChat().id === chatId) {
        const els = log.querySelectorAll(".msg.agent");
        const el = els[els.length - 1];
        if (el) el.innerHTML = mdToHtml(last.text);
        scrollBottom();
      }
      return null;
    }
  }
  return appendToChat(chatId, role, p.text);
}

window.bridgeApi.onChatChunk((p) => {
  const el = streamingTarget(p);
  if (el) scrollBottom();
});
window.bridgeApi.onChatErr((p) => {
  const el = streamingTarget({ kind: "err", text: p.text || JSON.stringify(p) });
  if (el) scrollBottom();
});
window.bridgeApi.onChatDone((p) => {
  const chatId = p.chatId || streaming;
  streaming = null;
  setBusy(false);
  // collapse this run's tool activity into one pill in the history
  const a = activity[chatId];
  if (a && a.lines.length) {
    activity[chatId] = null;
    const summary = "⚙ " + a.lines.length + (a.lines.length === 1 ? " step" : " steps") + " · " + synopsis(a.latest);
    appendToChat(chatId, "tool", summary, { detail: a.lines });
  }
  updateActivityRow();
  if (chatId && (!activeChat() || activeChat().id !== chatId)) renderSidebar();
  if (!p.code && chatId && activeChat() && activeChat().id === chatId) {
    const h = loadHist(chatId);
    const last = h[h.length - 1];
    if (!last || (last.role !== "agent" && last.role !== "tool") || !last.text.trim()) {
      appendToChat(chatId, "tool", "(the agent returned an empty reply)");
      scrollBottom();
    }
  }
  if (p.code) {
    appendToChat(chatId, "err", `opencode exited with code ${p.code} — see the app dashboard log`);
    scrollBottom();
  }
  input.focus();
});
window.bridgeApi.onChatStarted((p) => {
  streaming = p.chatId || streaming;
  activity[streaming] = { lines: [], latest: "" };
  updateActivityRow();
  setBusy(true);
});
window.bridgeApi.onChatStore((s) => {
  store = s;
  renderSidebar();
  renderMessages();
});

/* ---------- attachments ---------- */

let pendingFiles = [];

function renderChips() {
  fileChips.innerHTML = "";
  for (const f of pendingFiles) {
    const chip = document.createElement("span");
    chip.className = "fchip";
    const name = document.createElement("span");
    name.textContent = f.split("/").pop();
    name.title = f;
    const rm = document.createElement("span");
    rm.className = "rm";
    rm.textContent = "✕";
    rm.onclick = () => {
      pendingFiles = pendingFiles.filter((x) => x !== f);
      renderChips();
    };
    chip.appendChild(name);
    chip.appendChild(rm);
    fileChips.appendChild(chip);
  }
}

attachBtn.onclick = async () => {
  const r = await window.bridgeApi.pickFiles();
  if (!r.ok) return;
  for (const f of r.files) if (!pendingFiles.includes(f)) pendingFiles.push(f);
  renderChips();
};

/* ---------- preference persistence ---------- */

// opencode native variant tiers; migrate the old off/low/medium/high values
const savedThink = localStorage.getItem("vbthinking") || "default";
thinkingSel.value = [...thinkingSel.options].some((o) => o.value === savedThink) ? savedThink : "default";
modeSel.value = localStorage.getItem("vbmode") || "ask";
thinkingSel.onchange = () => localStorage.setItem("vbthinking", thinkingSel.value);
modeSel.onchange = () => localStorage.setItem("vbmode", modeSel.value);

/* ---------- sidebar collapse ---------- */

if (localStorage.getItem("vbcollapsed") === "1") document.body.classList.add("collapsed");
collapseBtn.onclick = () => {
  const on = document.body.classList.toggle("collapsed");
  localStorage.setItem("vbcollapsed", on ? "1" : "0");
};

/* ---------- send ---------- */

async function send() {
  const text = input.value.trim();
  if (!text || busy) return;
  const chat = activeChat();
  if (!chat) return;
  input.value = "";
  autosize();
  sendBtn.disabled = true;
  const el = appendToChat(chat.id, "user", text);
  if (el) scrollBottom();
  const files = pendingFiles.slice();
  const r = await window.bridgeApi.chatSend(text, modelSel.value, {
    thinking: thinkingSel.value,
    mode: modeSel.value,
    files,
  });
  if (!r.ok) {
    streaming = null;
    setBusy(false);
    const chat2 = activeChat();
    const id = chat2 ? chat2.id : chat.id;
    const errEl = appendToChat(id, "err", r.error);
    if (errEl) scrollBottom();
    return;
  }
  pendingFiles = [];
  renderChips();
  streaming = chat.id; // started event will confirm/overwrite
  setBusy(true);
}

function autosize() {
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 160) + "px";
}

/* ---------- wiring ---------- */

sendBtn.onclick = send;
stopBtn.onclick = () => window.bridgeApi.chatStop();
newChatBtn.onclick = async () => {
  if (busy) return;
  const p = project();
  if (!p) return;
  const r = await window.bridgeApi.createChat(p.id);
  if (!r.ok) alert(r.error);
};
projectBtn.onclick = (e) => {
  e.stopPropagation();
  projectForm.classList.remove("open");
  projectMenu.classList.toggle("open");
  renderProjectMenu();
};
document.addEventListener("click", (e) => {
  if (!projectMenu.contains(e.target) && !projectForm.contains(e.target) && e.target !== projectBtn) closeMenus();
});
document.getElementById("pfCancel").onclick = closeMenus;
document.getElementById("pfCreate").onclick = async () => {
  const name = document.getElementById("pfName").value.trim();
  const dir = document.getElementById("pfDir").value.trim();
  const r = await window.bridgeApi.createProject(name, dir);
  if (!r.ok) { alert(r.error); return; }
  document.getElementById("pfName").value = "";
  document.getElementById("pfDir").value = "";
  closeMenus();
};
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    send();
  }
});
input.addEventListener("input", () => {
  autosize();
  sendBtn.disabled = busy || !input.value.trim();
});

(async () => {
  const models = await window.bridgeApi.chatModels();
  for (const id of models) {
    const o = document.createElement("option");
    o.value = id;
    o.textContent = id;
    modelSel.appendChild(o);
  }
  store = await window.bridgeApi.chatProjects();
  renderSidebar();
  renderMessages();
  setBusy(false);
  input.focus();
})();
