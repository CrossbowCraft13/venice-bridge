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
const { MODELS, DEFAULT_MODEL, resolveModelId } = require("./models");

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
  bridgeWin.loadURL(VENICE_URL).catch((e) => log(`! could not load venice.ai: ${e.message}`));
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

function createTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, "assets", "tray.png"));
  tray = new Tray(icon.resize({ width: 22, height: 22 }));
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Open Dashboard", click: showDashboard },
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
    log(`! could not bind port ${PORT}: ${e.message}`);
  }

  setTimeout(queryPage, 2500);
  broadcast();
});

app.on("window-all-closed", () => {
  // keep running in the tray
});
app.on("before-quit", () => {
  app.isQuitting = true;
});

ipcMain.handle("bridge:getState", () => ({
  signedIn: state.signedIn,
  email: state.email,
  challenge: state.challenge,
  bridgeReady: state.bridgeReady,
  port: PORT,
  modelCount: state.liveModels.length || Object.keys(MODELS).length,
  defaultModel: DEFAULT_MODEL,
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
ipcMain.handle("bridge:copyCurl", () => `curl http://127.0.0.1:${PORT}/v1/chat/completions -H "Content-Type: application/json" -H "Authorization: Bearer venice" -d '{"model":"${DEFAULT_MODEL}","messages":[{"role":"user","content":"Hello!"}]}'`);
