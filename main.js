/**
 * main.js — Venice Bridge electron main process.
 *
 * Runs the real venice.ai web app in a hidden browser window ("the bridge").
 * You sign in through the app once; afterwards the window stays alive in the
 * background so the Clerk session keeps refreshing, and every API request is
 * forwarded through that page — real browser TLS, real cookies.
 */
const { app, BrowserWindow, Tray, Menu, ipcMain, shell, nativeImage } = require("electron");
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
const chat = { child: null, sessionId: null, busy: false };

const ANSI_RE = /[\u001B\u009B][[\]()#;?]*(?:\d{1,4}(?:[;:]\d{0,4})*[A-HJKSTfg-lmnprstuz]|\b[A-Z]|.)/g;
const stripAnsi = (s) => s.replace(ANSI_RE, "");

function chatWorkspace() {
  return process.env.VENICE_BRIDGE_WORKSPACE || path.join(app.getPath("home"), "Work");
}

function chatSendTo(channel, payload) {
  if (chatWin && !chatWin.isDestroyed()) chatWin.webContents.send(channel, payload);
}

function newestSessionId() {
  try {
    const out = require("child_process").execSync("opencode session list", {
      cwd: chatWorkspace(),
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

async function chatSend(text, model) {
  if (chat.busy) return { ok: false, error: "already running — stop it or wait" };
  const prompt = String(text || "").trim();
  if (!prompt) return { ok: false, error: "empty message" };
  // No default model: the model picked in the chat window is the one that
  // runs, or the send fails loudly instead of silently switching models.
  const modelId = resolveModelId(model, state.liveModels.map((m) => m.id));
  if (!modelId) {
    return { ok: false, error: model ? `unknown model: ${model}` : "pick a model in the dropdown first" };
  }
  writeChatConfig(modelId);
  const args = ["run", "-m", `venice-local/${modelId}`];
  if (chat.sessionId) args.push("-s", chat.sessionId);
  args.push(prompt);

  chat.busy = true;
  chatSendTo("chat:started", { model: modelId });

  const isNew = !chat.sessionId;
  await new Promise((resolve) => {
    const child = require("child_process").spawn("opencode", args, {
      cwd: chatWorkspace(),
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
      for (const line of lines) chatSendTo("chat:chunk", { kind: "text", text: stripAnsi(line) + "\n" });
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
        chatSendTo("chat:chunk", { kind: "tool", text: clean });
      }
    });
    child.on("error", (e) => {
      chatSendTo("chat:chunk", { kind: "err", text: `opencode failed to start: ${e.message}` });
      resolve();
    });
    child.on("close", (code) => {
      if (pending.trim()) chatSendTo("chat:chunk", { kind: "text", text: stripAnsi(pending) + "\n" });
      chat.child = null;
      chat.busy = false;
      if (code === 0 && isNew) chat.sessionId = newestSessionId();
      if (code !== 0) {
        // surface the real cause in both the chat window and the bridge log
        const cause = (errTail.filter(Boolean).slice(-2).join(" | ") || `exit code ${code}`).slice(0, 300);
        log(`✗ chat: opencode exit ${code}: ${cause}`);
        chatSendTo("chat:chunk", { kind: "err", text: `opencode failed: ${cause}` });
      }
      chatSendTo("chat:done", { code, sessionId: chat.sessionId });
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
    width: 980,
    height: 780,
    title: "Venice Bridge — Chat",
    autoHideMenuBar: true,
    backgroundColor: "#101014",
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
ipcMain.handle("chat:send", (_e, text, model) => chatSend(text, model));
ipcMain.handle("chat:stop", () => {
  stopChatChild();
  return true;
});
ipcMain.handle("chat:new", () => {
  if (chat.busy) return { ok: false, error: "stop the current reply first" };
  chat.sessionId = null;
  return { ok: true };
});
ipcMain.handle("chat:state", () => ({ busy: chat.busy, sessionId: chat.sessionId }));
ipcMain.handle("chat:models", () => {
  const ids = (state.liveModels.length ? state.liveModels : Object.entries(MODELS).map(([id]) => ({ id }))).map((m) => m.id);
  return ids;
});
