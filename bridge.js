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

  /** Parse one SSE frame ("event:"/"data:" lines) into an event object. */
  function parseFrame(frame) {
    let name = "";
    const dataLines = [];
    for (const line of frame.split("\n")) {
      if (line.startsWith(":")) continue; // keepalive comment
      if (line.startsWith("event:")) name = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) return null;
    const raw = dataLines.join("\n");
    if (raw === "[DONE]") return { type: "[DONE]" };
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === "object" && !obj.type && name) obj.type = name;
      return obj;
    } catch (e) {
      return name ? { type: name, raw } : { type: "unknown", raw: raw.slice(0, 2000) };
    }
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
    let ctrl = null;
    const bodyStream = new ReadableStream({
      start(c) {
        ctrl = c;
      },
    });
    const postPromise = fetch(
      "http://127.0.0.1:" + CFG.port + "/__bridge/event?id=" + encodeURIComponent(job.id),
      { method: "POST", headers: { "content-type": "application/x-ndjson" }, body: bodyStream, duplex: "half" }
    ).catch((err) => ({ ok: false, err: String(err) }));

    const post = (obj) => {
      try {
        ctrl.enqueue(new TextEncoder().encode(JSON.stringify(obj) + "\n"));
      } catch (e) {
        /* stream already closed */
      }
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
        ctrl.close();
        return { ok: false, status: res.status, error: err };
      }

      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      let done = false;
      while (!done) {
        const { value, done: rd } = await reader.read();
        if (rd) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const evt = parseFrame(frame);
          if (!evt) continue;
          if (evt.type === "[DONE]") {
            done = true;
            break;
          }
          post(evt);
        }
      }
      post({ type: "__end" });
      ctrl.close();
      const r = await postPromise.catch(() => null);
      return { ok: true, status: res.status, posted: !!(r && r.ok) };
    } catch (err) {
      const msg = String((err && err.message) || err);
      const status = /signed-out/i.test(msg) ? 401 : 502;
      post({ type: "__error", status, error: msg });
      try {
        ctrl.close();
      } catch (e) {}
      return { ok: false, status, error: msg };
    }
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

  window.__veniceBridge = { chat, auth, models, pageState, CFG };
})();
