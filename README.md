<img src="assets/icons/256x256.png" width="64" height="64" alt="">

# Venice Bridge

Use your **Venice.ai web account** as a local, OpenAI-compatible API. Venice Bridge runs the
real venice.ai web app in a **hidden browser** in the background — you sign in through the app
once, and every API request is then forwarded through that browser session, exactly as if you
were chatting on the website.

No API key, no subscription-API billing — the models you can use in the web chat work here.

```
agent / harness ──OpenAI SDK──▶ http://127.0.0.1:8717/v1 ──▶ hidden venice.ai browser ──▶ Venice
```

## Features

- **OpenAI-compatible** — `/v1/chat/completions` (streaming & non-streaming) and `/v1/models`
  work with any OpenAI SDK, agent or harness (OpenCode, aider, LangChain, …).
- **Login through the app** — when Venice isn't signed in, the app opens the venice.ai login
  page; once you're authenticated the browser hides itself and keeps the session alive.
- **Invisible browser backend** — the hidden browser is what talks to Venice: real browser TLS
  fingerprint (no Cloudflare headaches), automatically refreshed Clerk session tokens, client
  attestation — all handled inside the page itself.
- **Reasoning passthrough** — reasoning deltas map to `delta.reasoning_content`
  (`reasoning_effort` maps to Venice's reasoning modes).
- **OpenAI tool calling** — Venice's web endpoint doesn't accept OpenAI `tools`; the bridge
  emulates them with an enforced JSON envelope and retries malformed replies.
- **Live model catalogue** — `GET /v1/models` lists the free web models straight from your
  session (static fallback built in).

## Install & run

```bash
./Venice-Bridge-1.0.0-x86_64.AppImage
```

1. Click **Sign in to Venice** and log in to your account in the browser window.
2. The window hides itself. Point any OpenAI client at:

   - **Base URL:** `http://127.0.0.1:8717/v1`
   - **API key:** any value (e.g. `venice`)

```bash
curl http://127.0.0.1:8717/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer venice" \
  -d '{"model": "deepseek-v4-1-flash-free",
       "messages": [{"role": "user", "content": "Hello!"}]}'
```

The app lives in the system tray; closing windows keeps it running. Quit from the tray menu.

## Configuration (environment variables)

| Variable | Default | Meaning |
| --- | --- | --- |
| `VENICE_BRIDGE_PORT` | `8717` | Local server port (binds to 127.0.0.1 only) |
| `VENICE_BRIDGE_KEY` | *(any key accepted)* | Require a specific bearer key |
| `VENICE_WEB_MIDDLEFACE` | `0.1.1128` | Venice middleface version header pin |

## Notes & limits

- The session lives as long as the hidden browser does; it survives app restarts via the
  stored cookies. If Venice expires the session, the app asks you to sign in again.
- Images/vision inputs are not forwarded yet (text-only chat).
- The web endpoint ignores `temperature`, `top_p` and `max_tokens`.
- Only models flagged free in the web catalogue are offered; they are the ones the web chat
  serves without billing credits.
- Venice's undocumented web endpoints can change; if requests start failing after a Venice
  update, an updated bridge may be needed.

## Development

```bash
npm install
npm start            # run from source
npm run dist         # build the AppImage into dist/
```

Protocol details reverse-engineered from venice.ai web traffic; see
[opencode-venice-web's PROTOCOL.md](https://github.com/CanArslanDev/opencode-venice-web/blob/main/docs/PROTOCOL.md)
for the map of the endpoints this bridge uses.
