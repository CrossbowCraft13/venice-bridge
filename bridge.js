/**
 * bridge.js — injected into the hidden venice.ai page.
 *
 * Runs in the PAGE's own JS context, which is the whole point:
 *  - requests go out with the real browser's TLS fingerprint, so Cloudflare
 *    sees exactly what the venice.ai web app itself sends;
 *  - the Clerk session JWT is fetched from the page's own Clerk SDK
 *    (window.Clerk), which keeps it fresh while the hidden page lives;
 *  - origin / user-agent headers are the genuine article, nothing to spoof.
 *
 * Upstream SSE events are streamed back to the bridge's local HTTP server as
 * newline-delimited JSON (one POST per chat job). The script is (re)injected
 * on every navigation and is idempotent.
 */
(function () {
  if (window.__veniceBridge) return;
  const CFG = "__BRIDGE_CONFIG__";

  const INFERENCE_URL = "https://outerface.venice.ai/api/inference/chat/agents/ad-hoc";
  const ATTEST_URL = "https://outerface.venice.ai/api/app/user/client_attestation/mint";
  const MODELS_URL = "https://outerface.venice.ai/api/app/models";
  const ATTEST_TTL_MS = 5 * 60 * 1000;

  let attestation = null;
  let cachedToken = null;
  let tokenFlight = null;
  const controllers = new Map(); // jobId -> AbortController for in-flight chats
  const CLERK_QS = "?__clerk_api_version=2026-05-12&_clerk_js_version=6.39.0";

  /** Mint a fresh ~60s Clerk session JWT from the page (same-site cookies included). */
  async function mintToken() {
    const client = await fetch("https://clerk.venice.ai/v1/client" + CLERK_QS, { credentials: "include" });
    if (!client.ok) throw new Error("signed-out");
    const data = await client.json();
    const sessions = (data.response && data.response.sessions) || data.client && data.client.sessions || [];
    const active = sessions.find((s) => s.status === "active");
    if (!active) throw new Error("signed-out");
    const res = await fetch(
      `https://clerk.venice.ai/v1/client/sessions/${encodeURIComponent(active.id)}/tokens` + CLERK_QS,
      {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "organization_id=&tab_state=focused&force_origin=true",
      }
    );
    if (!res.ok) throw new Error("signed-out");
    const { jwt } = await res.json();
    let exp = Date.now() + 45_000;
    try {
      const claims = JSON.parse(atob(jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
      if (claims.exp) exp = claims.exp * 1000 - 15_000;
    } catch (e) {}
    return { jwt, expires: exp };
  }

  /** Best-effort Clerk session JWT: SDK -> mint from page -> __session cookie. */
  async function getToken() {
    try {
      if (window.Clerk && window.Clerk.session && typeof window.Clerk.session.getToken === "function") {
        const t = await window.Clerk.session.getToken();
        if (t) return t;
      }
      if (window.Clerk && window.Clerk.client && window.Clerk.client.sessions) {
        for (const s of Object.values(window.Clerk.client.sessions)) {
          if (s.status === "active" && typeof s.getToken === "function") {
            const t = await s.getToken();
            if (t) return t;
          }
        }
      }
    } catch (e) {
      /* fall through */
    }
    if (cachedToken && cachedToken.expires > Date.now()) return cachedToken.jwt;
    if (!tokenFlight) {
      tokenFlight = mintToken()
        .then((t) => {
          cachedToken = t;
          return t.jwt;
        })
        .finally(() => {
          tokenFlight = null;
        });
    }
    try {
      return await tokenFlight;
    } catch (e) {
      const m = document.cookie.match(/(?:^|;\s*)__session(?:_[A-Za-z0-9]+)?=([^;]+)/);
      if (m) return decodeURIComponent(m[1]);
      throw new Error("signed-out");
    }
  }

  async function getAttestation(token) {
    if (attestation && attestation.expires > Date.now() + 30_000) return attestation.value;
    try {
      const res = await fetch(ATTEST_URL, {
        method: "POST",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify({ env: {} }),
      });
      if (!res.ok) return null;
      const data = await res.json().catch(() => null);
      if (data && data.token) {
        attestation = { value: data.token, expires: Date.now() + ATTEST_TTL_MS };
        return data.token;
      }
    } catch (e) {
      /* attestation is best-effort; the backend may still accept the request */
    }
    return null;
  }

  function primaryEmail(user) {
    if (!user) return null;
    const id = user.primary_email_address_id;
    const found = (user.email_addresses || []).find((e) => e.id === id) || (user.email_addresses || [])[0];
    return (found && found.email_address) || null;
  }

  /**
   * Runs one upstream chat. Streams every parsed SSE event to the local
   * server as ndjson, resolves to { ok, status, error? } when finished.
   */
  async function chat(job) {
    const ac = new AbortController();
    controllers.set(job.id, ac);
    try {
      return await runChatInner(job, ac);
    } finally {
      controllers.delete(job.id);
    }
  }

  async function runChatInner(job, ac) {
    // Events are batched into string-body POSTs: ReadableStream request bodies
    // from the HTTPS page to the local server fail, plain bodies work.
    const eventUrl = "http://127.0.0.1:" + CFG.port + "/__bridge/event?id=" + encodeURIComponent(job.id);
    let sendQueue = [];
    let sending = false;
    const flush = () => {
      if (sending || !sendQueue.length) return;
      sending = true;
      const payload = sendQueue.map((e) => JSON.stringify(e) + "\n").join("");
      sendQueue = [];
      fetch(eventUrl, {
        method: "POST",
        headers: { "content-type": "application/x-ndjson" },
        body: payload,
        keepalive: true,
      })
        .then(() => {
          sending = false;
          flush();
        })
        .catch(() => {
          sending = false;
        });
    };
    const drain = () =>
      sendQueue.length || sending
        ? new Promise((r) => setTimeout(r, 10)).then(drain)
        : Promise.resolve();
    const post = (obj) => {
      sendQueue.push(obj);
      flush();
    };

    try {
      const token = await getToken();
      const attest = await getAttestation(token);
      const headers = {
        authorization: "Bearer " + token,
        "content-type": "application/json",
        "x-venice-middleface-version": CFG.middleface,
        "x-venice-request-timestamp-ms": String(Date.now()),
      };
      if (attest) headers["x-venice-client-attestation"] = attest;

      const res = await fetch(INFERENCE_URL, {
        method: "POST",
        headers,
        body: JSON.stringify(job.body),
        signal: ac.signal,
      });

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        let err = "HTTP " + res.status;
        try {
          const j = JSON.parse(text);
          err = (j.error && (j.error.message || j.error)) || j.message || err;
        } catch (e) {
          if (/Attention Required|Just a moment|cf-chl/i.test(text)) {
            err = "Cloudflare challenge on the inference route — sign in again through the app";
          } else if (text) {
            err = "HTTP " + res.status + ": " + text.slice(0, 300);
          }
        }
        post({ type: "__error", status: res.status, error: err });
        await drain();
        return { ok: false, status: res.status, error: err };
      }

      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      let event = "";
      const data = [];
      let finished = false;
      let bytes = 0;
      const flushLine = (line) => {
        if (line === "") {
          if (!data.length) {
            event = "";
            return null;
          }
          const raw = data.join("\n");
          data.length = 0;
          const name = event;
          event = "";
          if (raw === "[DONE]") return { type: "[DONE]" };
          try {
            const obj = JSON.parse(raw);
            if (obj && typeof obj === "object" && !obj.type && name) obj.type = name;
            return obj;
          } catch (e) {
            return name ? { type: name, raw: raw.slice(0, 2000) } : { type: "unknown", raw: raw.slice(0, 2000) };
          }
        }
        if (line.startsWith(":")) return null; // keepalive comment
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        let value = colon < 0 ? "" : line.slice(colon + 1);
        if (value.startsWith(" ")) value = value.slice(1);
        if (field === "event") event = value;
        else if (field === "data") data.push(value);
        return null;
      };
      while (!finished) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.length;
        buf += dec.decode(value, { stream: true });
        let match;
        while ((match = /\r\n|\r|\n/.exec(buf))) {
          const line = buf.slice(0, match.index);
          buf = buf.slice(match.index + match[0].length);
          const evt = flushLine(line);
          if (!evt) continue;
          if (evt.type === "[DONE]") {
            finished = true;
            break;
          }
          post(evt);
        }
      }
      post({ type: "__debug", status: res.status, contentType: res.headers.get("content-type"), bytes });
      post({ type: "__end" });
      await drain();
      return { ok: true, status: res.status, bytes };
    } catch (err) {
      if (ac.signal.aborted) {
        // deliberate abort (spinning server tool loop) — not an error
        post({ type: "__end" });
        await drain();
        return { ok: false, aborted: true };
      }
      const msg = String((err && err.message) || err);
      const status = /signed-out/i.test(msg) ? 401 : 502;
      post({ type: "__error", status, error: msg });
      await drain();
      return { ok: false, status, error: msg };
    }
  }

  /** Cancel an in-flight upstream chat (stops Venice's spinning tool loop). */
  function abortJob(id) {
    const ac = controllers.get(id);
    if (ac) {
      ac.abort();
      return true;
    }
    return false;
  }

  async function auth() {
    try {
      if (window.Clerk && window.Clerk.user && window.Clerk.user.id) {
        return { signedIn: true, email: primaryEmail(window.Clerk.user) };
      }
      if (window.Clerk && window.Clerk.client && window.Clerk.client.sessions) {
        for (const s of Object.values(window.Clerk.client.sessions)) {
          if (s.status === "active" && s.user) return { signedIn: true, email: primaryEmail(s.user) };
        }
      }
    } catch (e) {}
    // No SDK available on this page: probe Clerk's client endpoint with cookies.
    try {
      const res = await fetch("https://clerk.venice.ai/v1/client" + CLERK_QS, { credentials: "include" });
      if (!res.ok) return { signedIn: false };
      const data = await res.json();
      const sessions = (data.response && data.response.sessions) || [];
      const active = sessions.find((s) => s.status === "active");
      if (!active) return { signedIn: false };
      const user = active.user || {};
      const id = user.primary_email_address_id;
      const found = (user.email_addresses || []).find((e) => e.id === id) || (user.email_addresses || [])[0];
      return { signedIn: true, email: (found && found.email_address) || null };
    } catch (e) {
      return { signedIn: false };
    }
  }

  async function models() {
    const token = await getToken();
    const res = await fetch(MODELS_URL, { headers: { authorization: "Bearer " + token } });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return res.json();
  }

  function pageState() {
    return {
      title: document.title,
      challenge: /just a moment|attention required/i.test(document.title),
      hasClerk: !!window.Clerk,
    };
  }

  window.__veniceBridge = { chat, auth, models, pageState, abortJob, CFG };
})();
