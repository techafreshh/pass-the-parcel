# Pass the Parcel

A holiday party game for [Netlify Unwrapped](https://www.netlify.com/unwrapped/) — Track 1 (games),
built on **Netlify Server**: a long-lived Node process that holds the room state and the live
socket. The parcel only moves because a server says so.

## Run it locally

```bash
npm install
npm start           # http://localhost:8888
```

Open two tabs. The player count and the tick move in both at once; nothing is polled.

## How it maps to the platform

- `netlify/server/index.mjs` — one Express server with `ws` attached, which is the documented
  framework path for Netlify Server. It runs identically under plain `node`, so the socket layer
  is testable in CI without a deploy.
- `public/` — static client, served by the CDN in production and by Express locally.
- `GET /api/health` — status JSON, and the probe target for automated checks.

## Status

Skeleton. It proves the primitive end to end (server, socket, presence, push updates) before the
game itself is sliced into factory issues. Design doc:
`docs/superpowers/specs/2026-12-06-netlify-unwrapped-parcel-design.md`.
