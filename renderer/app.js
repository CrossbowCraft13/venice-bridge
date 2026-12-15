const dot = document.getElementById("dot");
const statusText = document.getElementById("statusText");
const email = document.getElementById("email");
const endpoint = document.getElementById("endpoint");
const modelCount = document.getElementById("modelCount");
const defaultModelEl = document.getElementById("defaultModel");
const logEl = document.getElementById("log");
const challenge = document.getElementById("challenge");

function applyState(s) {
  const connected = s.signedIn && s.bridgeReady !== false;
  dot.className = "dot " + (s.signedIn ? "ok" : "wait");
  statusText.textContent = s.signedIn
    ? s.challenge
      ? "Cloudflare check needed"
      : "Connected — forwarding through the hidden browser"
    : "Waiting for Venice sign-in";
  email.textContent = s.email || "";
  endpoint.textContent = `http://127.0.0.1:${s.port}/v1`;
  modelCount.textContent = s.modelCount || "–";
  challenge.classList.toggle("show", !!s.challenge);
}

document.getElementById("signIn").addEventListener("click", () => window.bridgeApi.signIn());
document.getElementById("openChat").addEventListener("click", () => window.bridgeApi.openChat());
document.getElementById("showBrowser").addEventListener("click", () => window.bridgeApi.openBrowser());
document.getElementById("refresh").addEventListener("click", () => window.bridgeApi.refreshModels());
document.getElementById("copyCurl").addEventListener("click", async (e) => {
  await navigator.clipboard.writeText(await window.bridgeApi.copyCurl());
  e.target.textContent = "Copied!";
  setTimeout(() => (e.target.textContent = "Copy curl"), 1200);
});

window.bridgeApi.onState(applyState);
window.bridgeApi.onLog((line) => {
  const div = document.createElement("div");
  div.textContent = line;
  logEl.appendChild(div);
  logEl.scrollTop = logEl.scrollHeight;
});

window.bridgeApi.getState().then((s) => {
  applyState(s);
  defaultModelEl.textContent = s.defaultModel || "…";
  (s.logs || []).forEach((line) => {
    const div = document.createElement("div");
    div.textContent = line;
    logEl.appendChild(div);
    logEl.scrollTop = logEl.scrollHeight;
  });
});
