# Pass the Parcel — PRD

Entry for **Netlify Unwrapped**, Track 1, theme **Games**, deadline Mon Dec 7 11:59pm PT
(Dec 8 08:59 WAT). The submission is judged by Netlify's CEO and CPO on three equal
criteria — **creativity**, **use of the featured primitive**, **polish** — after a
pass/fail gate for theme fit and meaningful primitive use.

**The primitive is Netlify Server.** A live room only exists because a long-lived
process owns the state and the socket. Nothing is polled, nothing is faked.

Read this whole file before writing code. It is the contract.

## 1. The product in one paragraph

A one-page holiday party game. You land in a room, three bot cousins are already
there, and you press start. Music plays and a parcel hops from player to player on the
beat, faster the more people tap. At an unpredictable moment the music stops, whoever
is holding it unwraps a layer and gets a small reveal, and the last layer wins the
prize. No accounts, no install, no persistence — rooms are ephemeral by design.

## 2. Hard constraints

- **Runtime:** Netlify Server. One entry file, `netlify/server/index.mjs`, is an
  Express server with `ws` attached, started with `app.listen(process.env.PORT)`.
  This is the documented framework path for Netlify Server.
- **Why Express + ws and not `upgradeWebSocket`:** the handler-style socket API only
  exists inside Netlify's runtime, so it cannot be tested locally. Ours runs
  identically under `node netlify/server/index.mjs`.
- **Dependencies:** `express` and `ws` only. No CSS frameworks, no animation
  libraries, no state libraries, no build step. Node 22, ESM.
- **No database, no filesystem persistence.** Room state is in-process memory and dies
  with the instance. That is correct, not a limitation to work around.
- **One instance.** Free plans run a single server instance, which is exactly what we
  want: every player shares one process, so in-memory rooms are consistent.
- **Must stay anonymous.** No login, no password, no team-only access. Automated
  checks assert an anonymous 200.
- **No new runtime env vars.** The app must work on a bare deploy.

## 3. Game rules (the state machine is the product)

A **room** holds 2–6 seats. Bots fill empty seats up to 4 participants total.

**States:** `lobby` → `passing` → `stopped` → `revealed` → (`passing` …) → `finished`.

- `lobby`: seats filled, waiting. Nothing moves. `POST /start` (or a WS `start`)
  begins the round.
- `passing`: the server's clock advances the parcel one position around the ring every
  `PASS_TICKS` ticks. A tick is 250ms. Default `PASS_TICKS = 6` (a hop every 1.5s).
- The server picks a **stop tick** at round start, from a seeded RNG, in
  `[STOP_MIN, STOP_MAX] = [24, 84]` ticks (6s–21s).
- At the stop tick: `stopped`, exactly one participant is the holder. Then `revealed`:
  layers decrement by one, the holder draws the next card from the deck.
- A reveal lasts `REVEAL_TICKS = 12` (3s), then the round returns to `passing` with a
  fresh stop tick.
- When the last layer is taken: `finished`, winner is that holder.
- **The last layer always lands on a human.** If the natural holder at the final stop
  is a bot and at least one human is present, the parcel hands to the earliest-joined
  human at that stop. Lucky beats fair: the prize must belong to whoever is watching.
- **Tempo tap:** any participant may tap. Each tap shortens the current pass interval
  by 1 tick, to a floor of 2, for that round only. Taps are rate-limited to one per
  seat per 500ms. Tapping is cooperative — the whole ring speeds up.

**Determinism requirement:** all randomness goes through one seeded generator
injectable by tests. Given the same seed and the same tick sequence, a room produces
identical results.

## 4. HTTP surface

All JSON. No auth. `roomId` is 6 characters, lowercase alphanumeric.

| Method | Path | Success | Failure |
|---|---|---|---|
| GET | `/api/health` | `200 {ok, rooms, seats, ticks, uptimeMs}` | — |
| POST | `/api/rooms` | `201 {roomId, state}` | `400` bad body |
| POST | `/api/rooms/:id/join` | `200 {state, playerId}` | `404` unknown, `409` full, `400` bad body |
| GET | `/api/rooms/:id` | `200 {state}` | `404` unknown |
| POST | `/api/rooms/:id/start` | `200 {state}` | `404`, `409` already started |
| POST | `/api/rooms/:id/tap` | `200 {state}` | `404`, `409` not passing |
| POST | `/api/rooms/:id/step` | `200 {state}` | `404` unknown, `400` bad `ticks` |
| * | anything else | — | `404` JSON, never `500` |

`/step` takes `{ticks: n}` (1 ≤ n ≤ 2000), advances the authoritative clock by n ticks
and returns the resulting state. It exists so a clock-driven game can be verified
without waiting, and it is honest: the server already owns the clock. It is not linked
from the client.

**Every handler validates input and returns a typed JSON error** `{error: "..."}`.
A malformed body is a 400, never a 500.

## 5. WebSocket protocol

Path `/ws`, same origin, `wss` in production. Server → client messages:

- `{type:"state", state}` — full state, broadcast on every tick while a round is live
  and on every meaningful transition. Payloads are small; do not build a diffing layer.
- `{type:"presence", players}` — live socket count for the room.
- `{type:"event", kind, ...}` — `pass`, `stop`, `reveal`, `finish`, `tap`.

Client → server: `{type:"tap"}`, `{type:"start"}`.

**Seat identity is a cookie**, `pid`, first-party, `HttpOnly=false`, 1 year. A reload
re-attaches to the same seat; a socket that dies re-attaches to the same seat on
reconnect. A seat whose socket has been gone for 15s is released. A seat created over
HTTP and never connected expires after 60s of clock time (probes do this). A seat is
never released while its socket is open. Capacity counts every live seat.

**Reconnect is a requirement, not a nicety.** Netlify closes sockets on idle, on every
deploy, and on instance rotation. The client reconnects with backoff, re-attaches to
its seat, and if the room is genuinely gone it offers a new one. A dropped socket must
never render an error.

## 6. The client

One page, `public/index.html`, plus `public/app.js` and `public/style.css`. No build
step, no bundler, no framework.

**First ten seconds:** a warm room already populated, your name on one seat, a parcel
resting, and one obvious button. Press start and the music and the hops begin.

**Surfaces:**
1. **Room view** — ring of participants, parcel between them, presence strip, room code.
2. **Reveal card** — one card per stop, laid over the room, dismissed by itself.
3. **Winner view** — the prize, the holder, "play again", the share link.

**Solo affordance:** a copy-link button with the line "open this in a second tab and
play against yourself", because the judge arrives alone. Also show the live player
count from the server so a lone visitor sees something that cannot be client-side.

**Audio:** synthesised with the Web Audio API, started by the start button (browsers
block autoplay). No audio files. A short looping melody, a hop blip, a stop chord, a
reveal shimmer. Mute control that persists in memory only.

**Stale rooms:** if the room is gone, the page says the party ended and offers a fresh
one. Never a raw error, never a blank screen.

## 7. Design tokens (do not invent your own)

Warm lamplight against cold dusk. Refined, not novelty-Santa. No red-and-green kitsch,
no emoji as decoration, no gradients that look like a SaaS landing page.

```css
--bg:        #0B1418;  /* night, faintly teal */
--surface:   #132025;
--surface-2: #1B2A30;
--line:      #26383F;
--ink:       #F3ECDD;  /* warm cream */
--muted:     #93A6AA;
--lamp:      #F0B968;  /* amber, the room's light */
--berry:     #C2554F;  /* wrapping paper, the one festive accent */
--frost:     #8FC7D6;
--good:      #7AC48D;

--r-sm: 8px;  --r-md: 14px;  --r-lg: 22px;  --r-pill: 999px;
--space: 4px;                 /* scale: 1,2,3,4,6,8,12,16 step multiples */
--ease-hop:    cubic-bezier(.34, 1.56, .64, 1);
--ease-settle: cubic-bezier(.22, .61, .36, 1);
```

- **Display type:** `ui-serif, Georgia, Cambria, "Times New Roman", serif`, tight
  tracking, large. It carries the craft; everything else is quiet.
- **UI type:** `ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif`.
- **Motion:** the parcel hop uses `--ease-hop`, never linear. Reveals rise and settle
  with `--ease-settle`. Card transitions 240ms, hops 420ms.
- **The parcel** is drawn in CSS: a cube face with `--berry` paper and a cream ribbon,
  rotated slightly. No images, no emoji.
- **Ambience:** one radial gradient of `--lamp` at very low opacity behind the ring.
  Nothing else moves that isn't game state.
- **Respect `prefers-reduced-motion`:** hops become instant position changes, reveals
  become fades.
- **Responsive:** the ring must work at 360px wide and on a laptop. Nothing may
  overflow horizontally at any width.

## 8. Backlog (slice in this order)

Titles are the factory's `capability — observable outcome` form. `Depends on` lines
go in the issue body.

1. `room lifecycle — creating and joining a room returns its state, and a full room refuses`
   create/join/get, seat cookies, capacity, 404/409, typed errors. Depends on: none.
2. `game core — a seeded room advances the parcel, stops once, and awards exactly one layer`
   Pure module, no IO: ring order, pass cadence, stop selection, layers, winner, human
   guarantee on the last layer. Unit tests. Depends on: 1.
3. `authoritative clock — the server drives a round from lobby to finished over ticks`
   Tick loop, state transitions, `/step` endpoint. Depends on: 2.
4. `socket layer — a browser receives pushed state and presence without polling`
   `ws` attach, state broadcast, presence, cookie re-attach, reconnect semantics.
   Depends on: 3.
5. `bots — a solo visitor gets three named cousins without doing anything`
   Fill to four, paced like humans, no seats. Depends on: 3.
6. `tempo tap — tapping speeds the ring up for everyone and is rate limited`
   WS tap, per-seat cooldown, interval floor. Depends on: 3.
7. `client shell — a visitor lands in a room from the URL and sees who is present`
   Room from URL, join, presence strip, share link with the second-tab line.
   Depends on: 4.
8. `client round — the parcel visibly hops and stops for exactly one revealed card`
   Ring layout, hop animation, reveal card, `prefers-reduced-motion`. Depends on: 7.
9. `audio — the round has music that starts on the gesture and stops at the stop`
   Web Audio synth, hop blip, stop chord, mute. Depends on: 8.
10. `winner — the last layer ends the round with the prize named`
    Finish state, play again, share. Depends on: 8.
11. `stale room — a dead room offers a fresh one instead of an error`
    Gone-room handling, reconnect backoff surfacing. Depends on: 7.
12. `design pass — every surface uses the token set at 360px and on desktop`
    Tokens wired, ambience, typography, focus states, contrast. Depends on: 9, 10, 11.
13. `hardening — malformed and adversarial requests never produce a 500`
    Body limits, unknown routes, oversized and wrong-typed payloads. Depends on: 1.
14. `observability — health reports rooms, seats and uptime for probes`
    Extend `/api/health`; keep it anonymous and cheap. Depends on: 1.

## 9. Definition of done

- `node --test` passes, including a socket test that boots the real server on a port
  and drives two `ws` clients (join, pushed state, tap, reconnect into the same seat).
- No route returns 500 for any input, including a 2MB body and `NaN` ticks.
- Anonymous 200 on `/` and `/api/health` from outside the team.
- Two separate devices in the same room see the same parcel without a reload.
- Looks deliberate at 360px, 768px and 1440px.
- No console errors on load, join, start, stop, reveal, finish, or a forced socket kill.

## 10. Out of scope

Accounts, persistence, scores over time, chat, sounds as files, a build step, a CSS
framework, an admin view, i18n, a settings page, more than one game mode, and anything
that requires a second server instance.
