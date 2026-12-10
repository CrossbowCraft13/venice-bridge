/**
 * upstream.js — runs chat jobs inside the hidden venice.ai page and converts
 * its SSE event stream into a consumable async iterator in the main process.
 *
 * The injected bridge script (bridge.js) fetches upstream from the page
 * context and streams parsed events back as ndjson to POST /__bridge/event;
 * this module correlates them by job id.
 */
const { randomUUID } = require("crypto");

/** @type {Map<string, { events: object[], wake: (()=>void)|null, closed: boolean }>} */
const jobs = new Map();

function createJob() {
  const job = { id: randomUUID(), events: [], wake: null, closed: false };
  jobs.set(job.id, job);
  return job;
}

function pushEvent(job, evt) {
  if (job.closed) return;
  job.events.push(evt);
  if (job.wake) {
    const w = job.wake;
    job.wake = null;
    w();
  }
}

function closeJob(job) {
  job.closed = true;
  if (job.wake) {
    const w = job.wake;
    job.wake = null;
    w();
  }
}

/**
 * Execute a chat in the hidden page. Returns { events, abort } where `events`
 * yields normalized upstream events and `abort()` cancels the in-flight
 * upstream fetch (used to stop Venice's own spinning tool loop).
 * @param {Electron.BrowserWindow} bridgeWindow the hidden venice.ai window
 * @param {object} veniceBody request body for /api/inference/chat/agents/ad-hoc
 * @yields {object} venice SSE events; throws Error with .status on failure
 */
function runChat(bridgeWindow, veniceBody) {
  const job = createJob();
  const script = `window.__veniceBridge.chat(${JSON.stringify({ id: job.id, body: veniceBody })})`;
  let result = null;
  let rerr = null;
  const resultP = bridgeWindow.webContents
    .executeJavaScript(script, true)
    .then((r) => {
      result = r;
    })
    .catch((e) => {
      rerr = new Error("bridge page unavailable: " + (e && e.message || e));
      rerr.status = 502;
    })
    .finally(() => {
      if (job.wake) {
        const w = job.wake;
        job.wake = null;
        w();
      }
    });

  async function* events() {
    try {
      let i = 0;
      for (;;) {
        while (i < job.events.length) {
          const evt = job.events[i++];
          if (evt.type === "__end") return;
          if (evt.type === "__error") {
            const err = new Error(evt.error || "upstream error");
            err.status = evt.status || 502;
            err.upstream = true;
            throw err;
          }
          yield evt;
        }
        if (rerr) throw rerr;
        if (result) {
          if (result.ok) return;
          const err = new Error(result.error || "upstream failed");
          err.status = result.status || 502;
          err.upstream = true;
          throw err;
        }
        await new Promise((res) => {
          job.wake = () => {
            job.wake = null;
            res();
          };
          // race guard: events/result may have landed while the promise was set up
          if (i < job.events.length || result || rerr || job.closed) if (job.wake) job.wake();
        });
      }
    } finally {
      closeJob(job);
      jobs.delete(job.id);
    }
  }

  return {
    events: events(),
    abort() {
      if (bridgeWindow && !bridgeWindow.isDestroyed()) {
        bridgeWindow.webContents
          .executeJavaScript(`window.__veniceBridge.abortJob(${JSON.stringify(job.id)})`, true)
          .catch(() => {});
      }
    },
  };
}

/** Entry point for POST /__bridge/event?id=... (ndjson body from the page). */
function handleEventPost(id, body) {
  const job = jobs.get(id);
  if (!job) return false;
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      pushEvent(job, JSON.parse(trimmed));
    } catch (e) {
      /* ignore malformed lines */
    }
  }
  return true;
}

module.exports = { runChat, handleEventPost };
