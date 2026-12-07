# Netlify Unwrapped submission — Pass the Parcel

**Live:** https://pass-the-parcel-qho6.netlify.app/
**Repo:** https://github.com/techafreshh/pass-the-parcel
**Track / theme:** Track 1 (Dec 1–7) · **Games**
**Featured primitive:** **Netlify Server**

## One line

A live holiday party game where the parcel moves because a Netlify Server owns the clock — open it
in two tabs and the same parcel passes between them.

## What it is

Open the link and you land in a room with three cousins already in it. Press once, the music starts,
and the parcel hops from person to person on a server-owned clock — faster if anyone taps. When the
music stops, whoever is holding it unwraps a layer and gets a small gift. The last layer is the
prize. No accounts, no install, works on a phone.

## How it uses Netlify Server

`netlify/server/index.mjs` is an Express app with `ws` attached, started with
`app.listen(process.env.PORT)` — the documented framework path for Netlify Server, with no functions,
no database and no build step.

The server is load-bearing, not decorative:

- **It owns the room.** Seats, bots, layers and the parcel position live in one long-lived process.
  Functions are stateless; this cannot be one.
- **It owns the clock.** A 250ms tick advances the parcel one seat every six ticks and fires the
  music stop exactly once per round. The client never decides where the parcel is.
- **It owns the connections.** Every open tab is a WebSocket on that same process, so two tabs show
  the same parcel at the same instant with no polling. Close a tab and your seat lights out for
  everyone else.
- **It survives being a real server.** Sockets drop on deploys and idle timeouts, so the client
  reconnects with backoff and re-attaches to the same seat by cookie instead of dropping the player.

Static files are served by Netlify's CDN; everything stateful goes to the server.

## Files for the form

- Desktop, mid-round: `screenshots/12-passing.png`
- The unwrap beat: `screenshots/13-reveal.png`
- **Two isolated browser contexts in one room** (the primitive made visible): `screenshots/22-pair-b.png`
- Mobile: `screenshots/23-mobile.png`

## Judging-criteria notes

- **Creativity / delight:** the unwrap is the game. Each layer gives a card with a line, not just a
  noun, and the last layer hands the prize to a real person even when bots are holding the parcel.
- **Primitive use:** described above; every claim is observable in devtools — one `/ws` connection,
  server-pushed state, presence that changes when tabs close.
- **Polish:** one primary action, keyboard focus rings, `prefers-reduced-motion`, 360px-to-desktop
  layout, and a stale room that offers a fresh one instead of erroring.

## Freeze

Judged deploy must be live before **Mon Dec 7, 11:59pm PT (Tue Dec 8, 08:59 WAT)**. No production
deploys after that until winners are announced on Dec 18. Site stays public and free through Dec 31.
