/**
 * main.js — Venice Bridge electron main process.
 *
 * Runs the real venice.ai web app in a hidden browser window ("the bridge").
 * You sign in through the app once; afterwards the window stays alive in the
 * background so the Clerk session keeps refreshing, and every API request is
 * forwarded through that page — real browser TLS, real cookies.
 */
const { app, BrowserWindow, Tray, Menu, ipcMain, shell, dialog, nativeImage } = require("electron");
const path = require("path");
const fs = require("fs");
const { ApiServer } = require("./server");
const { MODELS, resolveModelId } = require("./models");

const PORT = Number(process.env.VENICE_BRIDGE_PORT || 8717);

// The bridge must survive anything: log stray errors instead of dying.
// An unhandled EPIPE (client disconnecting mid-stream) used to kill the app.
function fatalLog(kind, err) {
  const line = `${kind}: ${(err && (err.stack || err.message)) || err}`;
  try {
    fs.appendFileSync(app.getPath("userData") + "/crash.log", new Date().toISOString() + " " + line + "\n");
  } catch (e) {}
  console.error(line);
}
process.on("uncaughtException", (e) => fatalLog("uncaught exception", e));
process.on("unhandledRejection", (e) => fatalLog("unhandled rejection", e));
const MIDDLEFACE_VERSION = process.env.VENICE_WEB_MIDDLEFACE || "0.1.1128";
const REQUIRED_KEY = process.env.VENICE_BRIDGE_KEY || null;
const VENICE_URL = "https://venice.ai";

// Parallel instances (tests) get their own profile via this override
if (process.env.VENICE_BRIDGE_USER_DATA) app.setPath("userData", process.env.VENICE_BRIDGE_USER_DATA);

// Single instance
if (!app.requestSingleInstanceLock()) {
  app.quit();
}
app.commandLine.appendSwitch("ozone-platform-hint", "auto"); // Wayland-friendly

let bridgeWin = null; // hidden browser with venice.ai loaded
let dashWin = null; // dashboard
let tray = null;
let apiServer = null;

const state = {
  signedIn: false,
  email: null,
  challenge: false,
  bridgeReady: false,
  liveModels: [],
  logs: [],
};

function log(line) {
  const stamped = `${new Date().toLocaleTimeString()} ${line}`;
  state.logs.push(stamped);
  if (state.logs.length > 400) state.logs.shift();
  // stdout may be a broken or blocked pipe (journal, scratch runners) — it
  // must never take the app down or wedge the event loop. The persistent
  // file append is the reliable sink.
  try {
    console.log(line);
  } catch (e) {}
  try {
    fs.appendFileSync(app.getPath("userData") + "/bridge.log", new Date().toISOString() + " " + line + "\n");
  } catch (e) {}
  if (dashWin && !dashWin.isDestroyed()) dashWin.webContents.send("bridge:log", stamped);
}

/** systemd sd_notify. Node has no AF_UNIX datagram support, so shell out to
 * systemd-notify — it reads NOTIFY_SOCKET from the inherited environment.
 * Pings run on the main event loop: if the process is stopped (SIGSTOP) or
 * the loop wedges, pings cease and systemd kills+restarts the service. */
function sdNotify(msg) {
  if (!process.env.NOTIFY_SOCKET) return;
  try {
    const { spawn } = require("child_process");
    const args = msg === "READY=1" ? ["--ready"] : ["--watchdog"];
    spawn("systemd-notify", args, { stdio: "ignore" }).unref();
  } catch (e) {}
}

function broadcast() {
  const payload = {
    signedIn: state.signedIn,
    email: state.email,
    challenge: state.challenge,
    bridgeReady: state.bridgeReady,
    port: PORT,
    modelCount: state.liveModels.length || Object.keys(MODELS).length,
    logs: state.logs.slice(-100),
  };
  if (dashWin && !dashWin.isDestroyed()) dashWin.webContents.send("bridge:state", payload);
  if (tray) {
    tray.setToolTip(`Venice Bridge — ${state.signedIn ? "connected" + (state.email ? ` (${state.email})` : "") : "waiting for sign-in"}\nhttp://127.0.0.1:${PORT}/v1`);
  }
}

function bridgeSource() {
  return fs
    .readFileSync(path.join(__dirname, "bridge.js"), "utf8")
    .replace('"__BRIDGE_CONFIG__"', JSON.stringify({ port: PORT, middleface: MIDDLEFACE_VERSION }));
}

async function injectBridge() {
  if (!bridgeWin || bridgeWin.isDestroyed()) return false;
  try {
    await bridgeWin.webContents.executeJavaScript(bridgeSource(), true);
    state.bridgeReady = true;
    return true;
  } catch (e) {
    state.bridgeReady = false;
    return false;
  }
}

async function queryPage() {
  if (!bridgeWin || bridgeWin.isDestroyed()) return null;
  try {
    await injectBridge();
    const st = await bridgeWin.webContents.executeJavaScript("window.__veniceBridge.pageState()", true);
    state.challenge = !!(st && st.challenge);
    const auth = await bridgeWin.webContents.executeJavaScript("window.__veniceBridge.auth()", true);
    const wasSignedIn = state.signedIn;
    state.signedIn = !!(auth && auth.signedIn);
    state.email = (auth && auth.email) || state.email;
    if (state.signedIn && !wasSignedIn) {
      log(`✓ signed in${state.email ? ` as ${state.email}` : ""}`);
      if (bridgeWin.isVisible()) {
        bridgeWin.hide();
        log("browser hidden — running in the background");
      }
      refreshModels().catch(() => {});
    }
    broadcast();
    return auth;
  } catch (e) {
    return null;
  }
}

let authPoll = null;
function startAuthPolling() {
  if (authPoll) return;
  authPoll = setInterval(async () => {
    if (!state.signedIn || state.challenge) await queryPage();
  }, 4000);
}

async function refreshModels() {
  if (!bridgeWin || bridgeWin.isDestroyed() || !state.signedIn) return;
  const raw = await bridgeWin.webContents.executeJavaScript(
    "window.__veniceBridge.models().catch(e => ({__err: String(e)}))",
    true
  );
  if (!raw || raw.__err) {
    log(`~ live model list unavailable (${(raw && raw.__err) || "no data"}), using built-in catalogue`);
    return;
  }
  const free = extractFreeModels(raw);
  if (free.length) {
    state.liveModels = free;
    log(`✓ fetched ${free.length} free web models`);
    broadcast();
  }
}

/** Tolerantly pull free text models out of the /api/app/models catalogue. */
function extractFreeModels(data) {
  const found = [];
  const seen = new Set();
  const visit = (node, depth) => {
    if (!node || typeof node !== "object" || depth > 4) return;
    if (Array.isArray(node)) {
      node.forEach((n) => visit(n, depth + 1));
      return;
    }
    if (typeof node.id === "string" && typeof node.usesCredits === "boolean") {
      if (node.usesCredits === false && !seen.has(node.id)) {
        seen.add(node.id);
        found.push({
          id: node.id,
          name: node.title || node.name || node.id,
          context_length: node.maxLength || node.context_length || node.contextWindow || undefined,
        });
      }
      return;
    }
    Object.values(node).forEach((v) => visit(v, depth + 1));
  };
  visit(data, 0);
  return found.slice(0, 100);
}

function createBridgeWindow() {
  bridgeWin = new BrowserWindow({
    width: 1280,
    height: 900,
    show: false,
    title: "Venice Bridge — browser",
    webPreferences: {
      backgroundThrottling: false, // keep Clerk's token refresh alive while hidden
    },
  });
  bridgeWin.webContents.setUserAgent(
    bridgeWin.webContents.getUserAgent().replace(/VeniceBridge|Electron\/[\d.]+ /g, "").replace(/venice-bridge\/[\d.]+ /gi, "")
  );
  bridgeWin.webContents.on("did-navigate", async () => {
    state.bridgeReady = false;
    broadcast();
    setTimeout(() => queryPage(), 1200);
  });
  bridgeWin.webContents.on("render-process-gone", () => {
    state.bridgeReady = false;
    log("! bridge browser crashed; restarting it");
    setTimeout(createBridgeWindow, 1000);
  });
  bridgeWin.on("close", (e) => {
    if (!app.isQuitting) {
      e.preventDefault();
      bridgeWin.hide();
    }
  });
  // the network may not be up yet (boot); retry with backoff
  (async () => {
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        await bridgeWin.loadURL(VENICE_URL);
        return;
      } catch (e) {
        log(`! venice.ai load attempt ${attempt}/5 failed: ${e.message}`);
        if (attempt < 5) await new Promise((r) => setTimeout(r, 6000 * attempt));
      }
    }
    log("! giving up loading venice.ai — use 'Show browser' on the dashboard and reload");
  })();
}

async function showSignIn() {
  if (!bridgeWin) createBridgeWindow();
  bridgeWin.show();
  bridgeWin.focus();
  broadcast();
  // poll aggressively while the user is on the sign-in flow
  for (let i = 0; i < 240; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    if (!bridgeWin || bridgeWin.isDestroyed() || !bridgeWin.isVisible()) break;
    const auth = await queryPage();
    if (auth && auth.signedIn) break;
  }
}

function createDashboard() {
  dashWin = new BrowserWindow({
    width: 560,
    height: 720,
    title: "Venice Bridge",
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  dashWin.loadFile(path.join(__dirname, "renderer", "index.html"));
  dashWin.on("close", (e) => {
    if (!app.isQuitting) {
      e.preventDefault();
      dashWin.hide();
    }
  });
}

function showDashboard() {
  if (!dashWin || dashWin.isDestroyed()) createDashboard();
  dashWin.show();
  dashWin.focus();
  broadcast();
}

/* ------------------------------------------------------------------ *
 * Built-in chat — an opencode agent whose provider is this bridge.
 *
 * Each message spawns `opencode run` with a dedicated config that pins the
 * Venice provider (auto-connected by construction). Sessions persist across
 * app restarts via opencode's own session ids; the conversation streams to
 * the chat window line by line as the agent works.
 * ------------------------------------------------------------------ */

let chatWin = null;
const chat = { child: null, busy: false };

const ANSI_RE = /[\u001B\u009B][[\]()#;?]*(?:\d{1,4}(?:[;:]\d{0,4})*[A-HJKSTfg-lmnprstuz]|\b[A-Z]|.)/g;
const stripAnsi = (s) => s.replace(ANSI_RE, "");

function chatWorkspace() {
  return process.env.VENICE_BRIDGE_WORKSPACE || path.join(app.getPath("home"), "Work");
}

/* --- projects & chats ------------------------------------------------
 * A project is a workspace directory; a chat is one opencode session in
 * it. The store persists in userData and is broadcast to the chat window
 * on every change. */

let chatStore = null;

function chatStorePath() {
  return path.join(app.getPath("userData"), "chat-projects.json");
}

function loadChatStore() {
  if (chatStore) return chatStore;
  try {
    chatStore = JSON.parse(fs.readFileSync(chatStorePath(), "utf8"));
  } catch (e) {
    chatStore = { activeProjectId: null, projects: [] };
  }
  if (!Array.isArray(chatStore.projects)) chatStore.projects = [];
  // first run: a default project on the default workspace
  if (!chatStore.projects.length) {
    const proj = {
      id: chatUid(),
      name: "Work",
      dir: chatWorkspace(),
      activeChatId: null,
      chats: [{ id: chatUid(), title: "New chat", sessionId: null, createdAt: Date.now() }],
    };
    proj.activeChatId = proj.chats[0].id;
    chatStore.projects.push(proj);
    chatStore.activeProjectId = proj.id;
  }
  return chatStore;
}

function saveChatStore() {
  try {
    fs.writeFileSync(chatStorePath(), JSON.stringify(chatStore, null, 2));
  } catch (e) {}
  if (chatWin && !chatWin.isDestroyed()) chatWin.webContents.send("chat:store", chatStore);
}

function chatUid() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

function activeChatOf(store) {
  const project = store.projects.find((p) => p.id === store.activeProjectId);
  if (!project) return { project: null, target: null };
  const target = project.chats.find((c) => c.id === project.activeChatId) || null;
  return { project, target };
}

function chatSendTo(channel, payload) {
  if (chatWin && !chatWin.isDestroyed()) chatWin.webContents.send(channel, payload);
}

function newestSessionId(cwd) {
  try {
    const out = require("child_process").execSync("opencode session list", {
      cwd: cwd || chatWorkspace(),
      encoding: "utf8",
      timeout: 15_000,
    });
    return (out.match(/ses_[a-z0-9]+/) || [null])[0];
  } catch (e) {
    return null;
  }
}

function stopChatChild() {
  if (chat.child) {
    try {
      chat.child.kill("SIGTERM");
    } catch (e) {}
    chat.child = null;
  }
  chat.busy = false;
}

async function chatSend(text, model, opts) {
  if (chat.busy) return { ok: false, error: "already running — stop it or wait" };
  const prompt = String(text || "").trim();
  if (!prompt) return { ok: false, error: "empty message" };
  opts = opts || {};
  // No default model: the model picked in the chat window is the one that
  // runs, or the send fails loudly instead of silently switching models.
  const modelId = resolveModelId(model, state.liveModels.map((m) => m.id));
  if (!modelId) {
    return { ok: false, error: model ? `unknown model: ${model}` : "pick a model in the dropdown first" };
  }
  const files = Array.isArray(opts.files) ? opts.files.map((f) => String(f).trim()).filter(Boolean) : [];
  for (const f of files) {
    if (!fs.existsSync(f)) return { ok: false, error: `attached file not found: ${f}` };
  }
  const store = loadChatStore();
  const { project, target } = activeChatOf(store);
  if (!project) return { ok: false, error: "create a project first" };
  let targetChat = target;
  if (!targetChat) {
    targetChat = { id: chatUid(), title: "New chat", sessionId: null, createdAt: Date.now() };
    project.chats.unshift(targetChat);
  }
  project.activeChatId = targetChat.id;
  if (!targetChat.title || targetChat.title === "New chat") targetChat.title = prompt.slice(0, 72);
  saveChatStore();

  writeChatConfig(modelId);
  writeProjectConfig(project.dir);
  // effort mode rides the opencode variant (#none/#low/#medium/#high/#xhigh/#max →
  // reasoning_effort on the wire, which the bridge maps to venice modes);
  // "default" (and legacy "off") sends no variant, like opencode's default tier
  const spec = opts.thinking && opts.thinking !== "default" && opts.thinking !== "off" ? `venice-chat/${modelId}#${opts.thinking}` : `venice-chat/${modelId}`;
  // --standalone: private server per run — the config written just above is
  // always what runs (the shared background service caches it per directory)
  const args = ["--standalone", "run", "-m", spec];
  for (const f of files) args.push("-f", f);
  if (opts.mode === "full") args.push("--auto");
  else if (opts.mode === "plan") args.push("--agent", "plan");
  if (targetChat.sessionId) args.push("-s", targetChat.sessionId);
  args.push(prompt);

  chat.busy = true;
  chatSendTo("chat:started", { model: modelId, projectId: project.id, chatId: targetChat.id });

  const chatId = targetChat.id;
  const projectId = project.id;
  const isNew = !targetChat.sessionId;
  await new Promise((resolve) => {
    const child = require("child_process").spawn("opencode", args, {
      cwd: project.dir,
      env: {
        ...process.env,
        OPENCODE_CONFIG: path.join(app.getPath("userData"), "opencode-chat.json"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    chat.child = child;
    let pending = "";
    child.stdout.on("data", (buf) => {
      pending += buf.toString("utf8");
      const lines = pending.split("\n");
      pending = lines.pop();
      for (const line of lines) chatSendTo("chat:chunk", { chatId, kind: "text", text: stripAnsi(line) + "\n" });
    });
    // stderr carries the run header and the agent's tool activity
    const errTail = [];
    let epending = "";
    child.stderr.on("data", (buf) => {
      epending += buf.toString("utf8");
      const lines = epending.split("\n");
      epending = lines.pop();
      for (const line of lines) {
        const clean = stripAnsi(line).trim();
        if (!clean || /^(>|❯)\s*build/.test(clean)) continue; // run header
        errTail.push(clean);
        if (errTail.length > 10) errTail.shift();
        chatSendTo("chat:chunk", { chatId, kind: "tool", text: clean });
      }
    });
    child.on("error", (e) => {
      chatSendTo("chat:chunk", { chatId, kind: "err", text: `opencode failed to start: ${e.message}` });
      resolve();
    });
    child.on("close", (code) => {
      if (pending.trim()) chatSendTo("chat:chunk", { chatId, kind: "text", text: stripAnsi(pending) + "\n" });
      chat.child = null;
      chat.busy = false;
      const store = loadChatStore();
      const doneProject = store.projects.find((p) => p.id === projectId);
      const doneChat = doneProject && doneProject.chats.find((c) => c.id === chatId);
      if (code === 0 && isNew && doneChat && !doneChat.sessionId) {
        doneChat.sessionId = newestSessionId(doneProject.dir);
        saveChatStore();
      }
      if (code !== 0) {
        // surface the real cause in both the chat window and the bridge log
        const cause = (errTail.filter(Boolean).slice(-2).join(" | ") || `exit code ${code}`).slice(0, 300);
        log(`✗ chat: opencode exit ${code}: ${cause}`);
        chatSendTo("chat:chunk", { chatId, kind: "err", text: `opencode failed: ${cause}` });
      }
      chatSendTo("chat:done", { code, chatId, sessionId: doneChat ? doneChat.sessionId : null });
      resolve();
    });
  });
  return { ok: true };
}

function writeChatConfig(modelId) {
  // No default model: every run pins its model with -m from the chat window's
  // dropdown; small tasks (session titles, summaries) ride along on whatever
  // the user picked for the current send.
  const cfg = {
    $schema: "https://opencode.ai/config.json",
    share: "disabled",
    autoupdate: false,
  };
  if (modelId) cfg.small_model = `venice-local/${modelId}`;
  fs.writeFileSync(path.join(app.getPath("userData"), "opencode-chat.json"), JSON.stringify(cfg, null, 2));
}

/* opencode run reads the project-level opencode.json (the OPENCODE_CONFIG env
 * var is only honored by some paths in this build). Idempotently ensure the
 * project has a venice-chat provider — our own handle on the bridge, separate
 * from the plugin-managed venice-local so the 60s plugin re-discovery can't
 * wipe the variants — with reasoning variants for every model this bridge
 * knows. Existing project settings are preserved. */
function writeProjectConfig(dir) {
  const file = path.join(dir, "opencode.json");
  let cfg = {};
  try {
    cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {}
  cfg.$schema = cfg.$schema || "https://opencode.ai/config.json";
  cfg.providers = cfg.providers || {};
  const vc = cfg.providers["venice-chat"] || {};
  vc.name = vc.name || "Venice Bridge Chat";
  vc.package = vc.package || "@opencode/ai/providers/openai-compatible";
  vc.settings = vc.settings || { baseURL: `http://127.0.0.1:${PORT}/v1`, apiKey: "none" };
  const variants = [
    { id: "none", settings: { reasoningEffort: "none" } },
    { id: "low", settings: { reasoningEffort: "low" } },
    { id: "medium", settings: { reasoningEffort: "medium" } },
    { id: "high", settings: { reasoningEffort: "high" } },
    { id: "xhigh", settings: { reasoningEffort: "xhigh" } },
    { id: "max", settings: { reasoningEffort: "max" } },
  ];
  const ids = new Set([...state.liveModels.map((m) => m.id), ...Object.keys(MODELS)]);
  vc.models = vc.models || {};
  for (const id of ids) {
    if (!vc.models[id]) {
      const image = /^(sd|sdxl|flux|krea|chroma|wai-illu|lustify|z-image|firered|qwen-edit|stable-diffusion|infedit)/i.test(id) || /image|diffusion|illu|edit/i.test(id);
      vc.models[id] = {
        capabilities: { tools: !image, input: image ? ["text", "image"] : ["text"], output: ["text"] },
        limit: { context: 128000, output: 32000 },
        variants,
      };
    } else {
      // app-owned block: keep the variant tiers in sync with the selector
      vc.models[id].variants = variants;
    }
  }
  cfg.providers["venice-chat"] = vc;
  try {
    fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
  } catch (e) {}
}

function openChat() {
  if (chatWin && !chatWin.isDestroyed()) {
    chatWin.show();
    chatWin.focus();
    return;
  }
  try {
    fs.mkdirSync(chatWorkspace(), { recursive: true });
  } catch (e) {}
  chatWin = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 720,
    minHeight: 520,
    title: "Venice Bridge — Chat",
    autoHideMenuBar: true,
    backgroundColor: "#141414",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  chatWin.loadFile(path.join(__dirname, "renderer", "chat.html"));
  chatWin.on("closed", () => {
    chatWin = null;
  });
}

function createTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, "assets", "tray.png"));
  tray = new Tray(icon.resize({ width: 22, height: 22 }));
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Open Dashboard", click: showDashboard },
      { label: "Open Chat", click: openChat },
      { label: "Sign in to Venice…", click: showSignIn },
      { type: "separator" },
      {
        label: `API: http://127.0.0.1:${PORT}/v1`,
        click: () => shell.openExternal(`http://127.0.0.1:${PORT}/health`),
      },
      { type: "separator" },
      {
        label: "Quit",
        click: () => {
          app.isQuitting = true;
          app.quit();
        },
      },
    ])
  );
  tray.on("double-click", showDashboard);
}

app.on("second-instance", showDashboard);
app.whenReady().then(async () => {
  createTray();
  createDashboard();
  createBridgeWindow();
  startAuthPolling();
  if (process.env.VENICE_BRIDGE_OPEN_CHAT === "1") setTimeout(openChat, 3000);

  apiServer = new ApiServer({
    getBridgeWindow: () => (bridgeWin && !bridgeWin.isDestroyed() ? bridgeWin : null),
    getAuth: async () => ({ signedIn: state.signedIn, email: state.email }),
    getLiveModels: () => state.liveModels,
    log,
    requiredKey: REQUIRED_KEY,
  });
  try {
    await apiServer.listen(PORT);
    sdNotify("READY=1");
    setInterval(() => sdNotify("WATCHDOG=1"), 15_000);
    log(`✓ OpenAI-compatible API on http://127.0.0.1:${PORT}/v1`);
  } catch (e) {
    log(`! could not bind port ${PORT}: ${e.message} — another instance owns it; exiting so it can serve`);
    // The single-instance lock has already focused the running instance's UI.
    app.exit(0);
    return;
  }

  setTimeout(queryPage, 2500);
  broadcast();
});

app.on("window-all-closed", () => {
  // keep running in the tray
});
app.on("before-quit", () => {
  app.isQuitting = true;
  stopChatChild();
});

ipcMain.handle("bridge:getState", () => ({
  signedIn: state.signedIn,
  email: state.email,
  challenge: state.challenge,
  bridgeReady: state.bridgeReady,
  port: PORT,
  modelCount: state.liveModels.length || Object.keys(MODELS).length,
  logs: state.logs.slice(-100),
}));
ipcMain.handle("bridge:signIn", () => {
  showSignIn();
});
ipcMain.handle("bridge:openBrowser", () => {
  if (bridgeWin && !bridgeWin.isDestroyed()) {
    bridgeWin.show();
    bridgeWin.focus();
  }
});
ipcMain.handle("bridge:refreshModels", async () => {
  await refreshModels().catch(() => {});
  return state.liveModels.length;
});
ipcMain.handle("bridge:copyCurl", () => {
  // example uses a model that actually exists right now, never a hardcoded default
  const example = (state.liveModels[0] && state.liveModels[0].id) || Object.keys(MODELS)[0];
  return `curl http://127.0.0.1:${PORT}/v1/chat/completions -H "Content-Type: application/json" -H "Authorization: Bearer venice" -d '{"model":"${example}","messages":[{"role":"user","content":"Hello!"}]}'`;
});

/* built-in chat */
ipcMain.handle("bridge:openChat", () => openChat());
ipcMain.handle("chat:send", (_e, text, model, opts) => chatSend(text, model, opts));
ipcMain.handle("chat:pickFiles", async () => {
  if (!chatWin || chatWin.isDestroyed()) return { ok: false, error: "chat window is gone" };
  const r = await dialog.showOpenDialog(chatWin, {
    title: "Attach files",
    properties: ["openFile", "multiSelections"],
  });
  return { ok: true, files: r.canceled ? [] : r.filePaths };
});
ipcMain.handle("chat:stop", () => {
  stopChatChild();
  return true;
});
ipcMain.handle("chat:projects", () => loadChatStore());
ipcMain.handle("chat:createProject", (_e, name, dir) => {
  const clean = String(name || "").trim().slice(0, 60);
  if (!clean) return { ok: false, error: "project name is required" };
  const store = loadChatStore();
  let target = String(dir || "").trim() || path.join(chatWorkspace(), clean.replace(/[^\w.-]+/gi, "-"));
  try {
    target = path.resolve(target.replace(/^~(?=$|\/)/, app.getPath("home")));
    fs.mkdirSync(target, { recursive: true });
  } catch (e) {
    return { ok: false, error: `cannot create directory: ${e.message}` };
  }
  const project = {
    id: chatUid(),
    name: clean,
    dir: target,
    activeChatId: null,
    chats: [{ id: chatUid(), title: "New chat", sessionId: null, createdAt: Date.now() }],
  };
  project.activeChatId = project.chats[0].id;
  store.projects.push(project);
  store.activeProjectId = project.id;
  saveChatStore();
  return { ok: true, projectId: project.id };
});
ipcMain.handle("chat:deleteProject", (_e, id) => {
  if (chat.busy) return { ok: false, error: "stop the current reply first" };
  const store = loadChatStore();
  store.projects = store.projects.filter((p) => p.id !== id);
  if (store.activeProjectId === id) {
    const next = store.projects[store.projects.length - 1];
    store.activeProjectId = next ? next.id : null;
  }
  saveChatStore();
  return { ok: true };
});
ipcMain.handle("chat:createChat", (_e, projectId) => {
  if (chat.busy) return { ok: false, error: "stop the current reply first" };
  const store = loadChatStore();
  const project = store.projects.find((p) => p.id === (projectId || store.activeProjectId));
  if (!project) return { ok: false, error: "no such project" };
  const fresh = { id: chatUid(), title: "New chat", sessionId: null, createdAt: Date.now() };
  project.chats.unshift(fresh);
  project.activeChatId = fresh.id;
  store.activeProjectId = project.id;
  saveChatStore();
  return { ok: true, chatId: fresh.id };
});
ipcMain.handle("chat:deleteChat", (_e, projectId, chatId) => {
  if (chat.busy) return { ok: false, error: "stop the current reply first" };
  const store = loadChatStore();
  const project = store.projects.find((p) => p.id === projectId);
  if (!project) return { ok: false, error: "no such project" };
  project.chats = project.chats.filter((c) => c.id !== chatId);
  if (project.activeChatId === chatId) project.activeChatId = project.chats[0] ? project.chats[0].id : null;
  saveChatStore();
  return { ok: true };
});
ipcMain.handle("chat:select", (_e, projectId, chatId) => {
  const store = loadChatStore();
  if (projectId && store.projects.some((p) => p.id === projectId)) store.activeProjectId = projectId;
  const project = store.projects.find((p) => p.id === store.activeProjectId);
  if (chatId && project && project.chats.some((c) => c.id === chatId)) project.activeChatId = chatId;
  saveChatStore();
  return { ok: true };
});
ipcMain.handle("chat:state", () => ({ busy: chat.busy }));
ipcMain.handle("chat:models", () => {
  const ids = (state.liveModels.length ? state.liveModels : Object.entries(MODELS).map(([id]) => ({ id }))).map((m) => m.id);
  return ids;
});
