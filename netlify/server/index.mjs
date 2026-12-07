import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { WebSocketServer } from "ws";
import { createRoom, TICK_MS } from "./game.mjs";
import { ensureBots, ringPlayers, publicPlayers, botIdsFromGame } from "./bots.mjs";
import { friendlyName } from "./names.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, "../../public");
const PORT = Number(process.env.PORT || 8888);

const MAX_SEATS = 6;
const TAP_COOLDOWN_MS = 500;
const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const DEAD_SOCKET_RELEASE_MS = 15000;
const UNCONNECTED_SEAT_EXPIRY_MS = 60000;
const SWEEP_INTERVAL_MS = 5000;

function newId(length) {
  const bytes = crypto.randomBytes(length);
  let id = "";
  for (const byte of bytes) id += ID_ALPHABET[byte % ID_ALPHABET.length];
  return id;
}

// In-process rooms. Ephemeral by design: state dies with the instance.
const rooms = new Map();

function getPid(req) {
  const header = req.headers.cookie;
  if (typeof header !== "string") return null;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() === "pid") {
      const raw = part.slice(index + 1).trim();
      try {
        return decodeURIComponent(raw);
      } catch {
        // Malicious encodings (e.g. pid=%E0%A4%A) must never throw.
        return raw || null;
      }
    }
  }
  return null;
}

function humanSeats(room) {
  return (room.seats ?? []).map((seat) => ({
    id: seat.id,
    name: seat.name,
    pid: seat.id,
    bot: false,
    isBot: false,
  }));
}

// Maps a frozen game ring back to public entries: humans resolve to their
// seat name plus `pid`, bots resolve to their cousin name with no `pid` key.
function gamePlayers(room, snap) {
  return snap.players.map((p) => {
    if (p.isBot) {
      const bot = (room.bots ?? []).find((b) => b.id === p.id);
      return { id: p.id, name: bot ? bot.name : p.id, bot: true, isBot: true };
    }
    const seat = (room.seats ?? []).find((s) => s.id === p.id);
    return { id: p.id, name: seat ? seat.name : p.id, pid: p.id, bot: false, isBot: false };
  });
}

// Flat public shape: `state` is always a string so probes can read it back.
// `seats` is humans only; `players` is the full ring (frozen once started).
function publicState(room) {
  const seats = humanSeats(room);
  let players;
  let snap = null;
  if (!room.game) {
    players = publicPlayers(room);
  } else {
    try {
      snap = room.game.getState();
    } catch {
      snap = null;
    }
    players = snap ? gamePlayers(room, snap) : publicPlayers(room);
  }
  const base = {
    roomId: room.id,
    layers: snap ? snap.layers : room.layers,
    players,
    seats,
  };
  if (!room.game) {
    return { ...base, state: "lobby", ticks: 0, holder: null, winner: null, prize: null, reveals: [] };
  }
  if (!snap) {
    try {
      snap = room.game.getState();
    } catch {
      return { ...base, state: "lobby", ticks: 0, holder: null, winner: null, prize: null, reveals: [] };
    }
  }
  return {
    ...base,
    state: snap.state,
    ticks: snap.ticks,
    holderIndex: snap.holderIndex,
    holder: snap.holder,
    stopTick: snap.stopTick,
    layers: snap.layers,
    winner: snap.winner,
    prize: snap.prize ?? null,
    reveals: snap.reveals ?? [],
    interval: snap.interval,
    passInterval: snap.interval,
  };
}

function hasOpenSocketFor(room, pid) {
  const sockets = room.sockets;
  if (!sockets) return false;
  for (const sock of sockets) {
    if (sock.pid === pid && sock.readyState === 1) return true;
  }
  return false;
}

function emitState(room) {
  let data;
  try {
    data = JSON.stringify({ type: "state", ...publicState(room) });
  } catch {
    return;
  }
  const sockets = room.sockets;
  if (!sockets) return;
  for (const client of sockets) {
    try {
      if (client.readyState === 1) client.send(data);
    } catch {
      // A dead socket must never throw the notify path.
    }
  }
}

function emitPresence(room) {
  let data;
  try {
    data = JSON.stringify({
      type: "presence",
      roomId: room.id,
      players: room.sockets ? room.sockets.size : 0,
    });
  } catch {
    return;
  }
  const sockets = room.sockets;
  if (!sockets) return;
  for (const client of sockets) {
    try {
      if (client.readyState === 1) client.send(data);
    } catch {
      // A dead socket must never throw the notify path.
    }
  }
}

function emitEvent(room, kind, extra) {
  let data;
  try {
    data = JSON.stringify({
      type: "event",
      kind,
      roomId: room.id,
      ...(extra && typeof extra === "object" ? extra : {}),
    });
  } catch {
    return;
  }
  const sockets = room.sockets;
  if (!sockets) return;
  for (const client of sockets) {
    try {
      if (client.readyState === 1) client.send(data);
    } catch {
      // A dead socket must never throw the notify path.
    }
  }
}

function startGame(room) {
  ensureBots(room);
  room.game = createRoom({
    seed: room.seed,
    players: ringPlayers(room),
    layers: room.layers,
  });
  room.game.start();
}

// Advances exactly n ticks one tick at a time, collecting crossed transition
// kinds (pass/stop/reveal/finish) without emitting. Callers broadcast one
// state snapshot first, then one event per crossed kind, in order.
function collectStepEvents(room, n) {
  const kinds = [];
  for (let i = 0; i < n; i += 1) {
    let before;
    try {
      before = room.game.getState();
    } catch {
      break;
    }
    if (before.state === "lobby" || before.state === "finished") break;
    const beforeState = before.state;
    const beforeHolder = before.holderIndex;
    try {
      room.game.advanceTicks(1);
    } catch {
      break;
    }
    let after;
    try {
      after = room.game.getState();
    } catch {
      break;
    }
    // Silent bot tempo: one rotating cousin taps every 4th tick while
    // passing. The core 2-tick cooldown already rate-limits; no event out.
    if (after.state === "passing" && after.ticks % 4 === 0) {
      try {
        const bots = botIdsFromGame(after.players);
        if (bots.length > 0) {
          const pick = bots[Math.floor(after.ticks / 4) % bots.length];
          try {
            room.game.tap(pick);
          } catch {
            // A rejected auto-tap never breaks the step.
          }
          try {
            after = room.game.getState();
          } catch {
            // Keep the pre-tap snapshot on read failure.
          }
        }
      } catch {
        // Auto-taps never break the step.
      }
    }
    if (after.state === "passing" && beforeState === "passing" && after.holderIndex !== beforeHolder) {
      kinds.push("pass");
    } else if (beforeState === "passing" && after.state === "stopped") {
      kinds.push("stop");
    } else if (beforeState === "stopped" && after.state === "revealed") {
      kinds.push("reveal");
    } else if (after.state === "finished" && beforeState !== "finished") {
      kinds.push("finish");
      break;
    }
    if (after.state === "finished") break;
  }
  return kinds;
}

function bad(res, status, message) {
  return res.status(status).json({ error: message });
}

// Wall-clock tempo guard: one counted tap per seat per TAP_COOLDOWN_MS.
// The pure core keeps its own 2-tick cooldown; this map paces wall-clock
// spam over HTTP and WS. Only counted taps move the window.
function tryTempoTap(room, playerId, nowMs) {
  if (!room.lastTapMs || !(room.lastTapMs instanceof Map)) room.lastTapMs = new Map();
  const last = room.lastTapMs.get(playerId);
  if (last !== undefined && nowMs - last < TAP_COOLDOWN_MS) return false;
  let counted = false;
  try {
    counted = room.game.tap(playerId);
  } catch {
    return false;
  }
  if (counted) room.lastTapMs.set(playerId, nowMs);
  return counted;
}

const app = express();
const startedAt = Date.now();
let ticks = 0;

// JSON bodies only, capped well above legitimate (<1KB) payloads so adversarial
// multi-MB bodies are rejected. Parser failures map to typed 400s/413 below, never 500s.
app.use(express.json({ limit: "100kb", strict: true }));

app.get("/api/health", (_req, res) => {
  let seats = 0;
  for (const room of rooms.values()) {
    try {
      if (room && Array.isArray(room.seats)) seats += room.seats.length;
    } catch {
      // One bad room must never abort the liveness probe.
    }
  }
  res.json({
    ok: true,
    rooms: rooms.size,
    seats,
    ticks,
    uptimeMs: Date.now() - startedAt,
  });
});

app.post("/api/rooms", (req, res) => {
  const body = req.body ?? {};
  if (body !== null && typeof body !== "object") return bad(res, 400, "body must be a JSON object");
  const input = typeof body === "object" ? body : {};
  if (Array.isArray(input)) return bad(res, 400, "body must be a JSON object");
  let { seed, layers } = input;
  if (seed === undefined) seed = Math.floor(Math.random() * 2 ** 31);
  if (layers === undefined) layers = 3;
  if (typeof seed !== "number" || !Number.isFinite(seed)) return bad(res, 400, "seed must be a number");
  if (!Number.isInteger(layers) || layers < 1) return bad(res, 400, "layers must be an integer >= 1");
  let roomId = newId(6);
  while (rooms.has(roomId)) roomId = newId(6);
  const room = {
    id: roomId,
    seed,
    layers,
    seats: [],
    bots: [],
    game: null,
    createdAt: Date.now(),
    sockets: new Set(),
    releaseTimers: new Map(),
    lastTapMs: new Map(),
  };
  rooms.set(roomId, room);
  const playerId = `p-${newId(6)}`;
  room.seats.push({
    id: playerId,
    name: friendlyName(room.seats.map((seat) => seat.name)),
    isBot: false,
    createdAt: Date.now(),
  });
  try {
    ensureBots(room);
  } catch {
    // Bot fill must never break room creation.
  }
  res.setHeader("Set-Cookie", `pid=${encodeURIComponent(playerId)}; Path=/; Max-Age=31536000; SameSite=Lax`);
  return res.status(201).json({ roomId, playerId, state: "lobby", ...publicState(room) });
});

app.get("/api/rooms/:id", (req, res) => {
  const room = rooms.get(req.params.id);
  if (!room) return bad(res, 404, "unknown room");
  return res.json({ roomId: room.id, ...publicState(room) });
});

app.post("/api/rooms/:id/join", (req, res) => {
  const room = rooms.get(req.params.id);
  if (!room) return bad(res, 404, "unknown room");
  const body = req.body ?? {};
  if (body !== null && typeof body !== "object") return bad(res, 400, "body must be a JSON object");
  const input = typeof body === "object" && !Array.isArray(body) ? body : null;
  if (!input) return bad(res, 400, "body must be a JSON object");
  if (input.name !== undefined && typeof input.name !== "string") {
    return bad(res, 400, "name must be a string");
  }
  const cookiePid = getPid(req);
  if (cookiePid) {
    const existing = room.seats.find((seat) => seat.id === cookiePid);
    if (existing) {
      res.setHeader("Set-Cookie", `pid=${encodeURIComponent(existing.id)}; Path=/; Max-Age=31536000; SameSite=Lax`);
      return res.json({ playerId: existing.id, state: "lobby", ...publicState(room) });
    }
  }
  if (room.seats.length >= MAX_SEATS) return bad(res, 409, "room is full");
  let playerId = `p-${newId(6)}`;
  while (room.seats.some((seat) => seat.id === playerId) || playerId === cookiePid) playerId = `p-${newId(6)}`;
  const name =
    typeof input.name === "string" && input.name.trim() !== ""
      ? input.name.trim()
      : friendlyName(room.seats.map((seat) => seat.name));
  room.seats.push({ id: playerId, name, isBot: false, createdAt: Date.now() });
  try {
    if (!room.game) ensureBots(room);
  } catch {
    // Bot refill must never break the join.
  }
  res.setHeader("Set-Cookie", `pid=${encodeURIComponent(playerId)}; Path=/; Max-Age=31536000; SameSite=Lax`);
  const out = { playerId, state: "lobby", ...publicState(room) };
  try {
    emitState(room);
  } catch {
    // Notify must never break the HTTP path.
  }
  return res.json(out);
});

app.post("/api/rooms/:id/start", (req, res) => {
  const room = rooms.get(req.params.id);
  if (!room) return bad(res, 404, "unknown room");
  if (room.game) return bad(res, 409, "room has already started");
  const body = req.body ?? {};
  if (body !== null && typeof body !== "object") return bad(res, 400, "body must be a JSON object");
  const input = typeof body === "object" && !Array.isArray(body) ? body : null;
  if (!input) return bad(res, 400, "body must be a JSON object");
  if (input.layers !== undefined && (!Number.isInteger(input.layers) || input.layers < 1)) {
    return bad(res, 400, "layers must be an integer >= 1");
  }
  if (input.layers !== undefined) room.layers = input.layers;
  try {
    startGame(room);
  } catch (err) {
    room.game = null;
    return bad(res, 400, err instanceof Error ? err.message : "cannot start room");
  }
  const out = { roomId: room.id, ...publicState(room) };
  try {
    emitState(room);
  } catch {
    // Notify must never break the HTTP path.
  }
  return res.json(out);
});

app.post("/api/rooms/:id/tap", (req, res) => {
  const room = rooms.get(req.params.id);
  if (!room) return bad(res, 404, "unknown room");
  let passing = false;
  try {
    passing = !!room.game && room.game.getState().state === "passing";
  } catch {
    passing = false;
  }
  if (!passing) {
    return bad(res, 409, "room is not passing");
  }
  const body = req.body ?? {};
  if (body !== null && typeof body !== "object") return bad(res, 400, "body must be a JSON object");
  const input = typeof body === "object" && !Array.isArray(body) ? body : null;
  if (!input) return bad(res, 400, "body must be a JSON object");
  const cookiePid = getPid(req);
  const bodyPid = typeof input.playerId === "string" ? input.playerId : null;
  const playerId = cookiePid ?? bodyPid;
  if (!playerId) return bad(res, 400, "playerId is required");
  let known = false;
  try {
    if (room.game) {
      known = room.game.getState().players.some((p) => p.id === playerId);
    } else {
      known = ringPlayers(room).some((p) => p.id === playerId);
    }
  } catch {
    known = false;
  }
  if (!known) {
    return bad(res, 400, "unknown player");
  }
  const counted = tryTempoTap(room, playerId, Date.now());
  const out = { roomId: room.id, ...publicState(room) };
  if (counted) {
    try {
      emitState(room);
    } catch {
      // Notify must never break the HTTP path.
    }
    try {
      emitEvent(room, "tap", { playerId });
    } catch {
      // Notify must never break the HTTP path.
    }
  }
  return res.json(out);
});

app.post("/api/rooms/:id/step", (req, res) => {
  const room = rooms.get(req.params.id);
  if (!room) return bad(res, 404, "unknown room");
  const body = req.body ?? {};
  if (body !== null && typeof body !== "object") return bad(res, 400, "body must be a JSON object");
  const input = typeof body === "object" && !Array.isArray(body) ? body : null;
  if (!input) return bad(res, 400, "body must be a JSON object");
  const ticksToAdvance = input.ticks;
  if (!Number.isInteger(ticksToAdvance) || ticksToAdvance < 1 || ticksToAdvance > 2000) {
    return bad(res, 400, "ticks must be an integer 1..2000");
  }
  if (!room.game) return bad(res, 409, "room has not started");
  let kinds = [];
  try {
    kinds = collectStepEvents(room, ticksToAdvance);
  } catch (err) {
    return bad(res, 400, err instanceof Error ? err.message : "cannot step room");
  }
  const out = { roomId: room.id, ...publicState(room) };
  try {
    emitState(room);
  } catch {
    // Notify must never break the HTTP path.
  }
  try {
    for (const kind of kinds) emitEvent(room, kind);
  } catch {
    // Notify must never break the HTTP path.
  }
  return res.json(out);
});

app.post("/api/rooms/:id/reset", (req, res) => {
  const room = rooms.get(req.params.id);
  if (!room) return bad(res, 404, "unknown room");
  const body = req.body ?? {};
  if (body !== null && typeof body !== "object") return bad(res, 400, "body must be a JSON object");
  const input = typeof body === "object" && !Array.isArray(body) ? body : null;
  if (!input) return bad(res, 400, "body must be a JSON object");
  room.game = null;
  room.lastTapMs = new Map();
  try {
    ensureBots(room);
  } catch {
    // Bot refill must never break the reset path.
  }
  const out = { roomId: room.id, ...publicState(room) };
  try {
    emitState(room);
  } catch {
    // Notify must never break the HTTP path.
  }
  return res.json(out);
});

app.use(express.static(publicDir));

// Unknown routes are typed JSON 404s, never 500s.
app.use((req, res) => {
  res.status(404).json({ error: `not found: ${req.method} ${req.path}` });
});

// Body-parser failures (malformed JSON, oversized bodies) are typed JSON, never 500s.
app.use((err, _req, res, _next) => {
  if (res.headersSent) return _next(err);
  if (err && (err.type === "entity.parse.failed" || err.status === 400)) {
    return bad(res, 400, "malformed JSON body");
  }
  if (err && (err.type === "entity.too.large" || err.status === 413)) {
    return bad(res, 413, "body too large");
  }
  return bad(res, 400, "bad request");
});

const server = app.listen(PORT, () => {
  console.log(`pass-the-parcel listening on ${PORT}`);
});

const wss = new WebSocketServer({ server, path: "/ws" });

function broadcast(payload) {
  let data;
  try {
    data = JSON.stringify(payload);
  } catch {
    return;
  }
  for (const client of wss.clients) {
    try {
      if (client.readyState === 1) client.send(data);
    } catch {
      // A dead socket must never throw the tick loop.
    }
  }
}

wss.on("connection", (socket, req) => {
  socket.on("error", () => {
    // A dead socket must never throw.
  });

  let roomId = null;
  try {
    const url = new URL(req?.url ?? "/ws", "http://localhost");
    roomId = url.searchParams.get("room");
  } catch {
    roomId = null;
  }

  if (!roomId) {
    socket.send(JSON.stringify({ type: "hello", ticks, players: wss.clients.size }));
    broadcast({ type: "presence", players: wss.clients.size });

    socket.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.type === "ping") {
        socket.send(JSON.stringify({ type: "pong", ticks, at: Date.now() }));
      }
    });

    socket.on("close", () => {
      broadcast({ type: "presence", players: wss.clients.size });
    });
    return;
  }

  const room = rooms.get(roomId);
  if (!room) {
    try {
      socket.send(JSON.stringify({ type: "error", error: "unknown room" }));
    } catch {
      // Ignore send failures on a socket that is already gone.
    }
    try {
      socket.close();
    } catch {
      // Ignore close failures.
    }
    return;
  }
  if (!room.sockets) room.sockets = new Set();
  if (!room.releaseTimers) room.releaseTimers = new Map();

  let cookiePid = null;
  try {
    cookiePid = getPid(req);
  } catch {
    cookiePid = null;
  }

  // Adopt-or-reattach: a cookie pid that already holds a seat re-attaches to
  // it; a cookie pid with no seat adopts it verbatim while the room has room.
  // A cookie matching a bot id is never adopted (bots hold no seats), so the
  // socket stays a spectator with no duplicate ring id.
  // Sockets with no cookie (or a full room) are spectators: they receive
  // state and presence but hold no seat, because only HTTP can Set-Cookie.
  let seatId = null;
  if (cookiePid) {
    const existing = room.seats.find((seat) => seat.id === cookiePid);
    if (existing) {
      seatId = existing.id;
      const pending = room.releaseTimers.get(seatId);
      if (pending) {
        try {
          clearTimeout(pending);
        } catch {
          // Ignore timer failures.
        }
        room.releaseTimers.delete(seatId);
      }
      if (!existing.connectedAt) existing.connectedAt = Date.now();
    } else if (room.seats.length < MAX_SEATS && !(room.bots ?? []).some((bot) => bot.id === cookiePid)) {
      const now = Date.now();
      room.seats.push({ id: cookiePid, name: cookiePid, isBot: false, createdAt: now, connectedAt: now });
      seatId = cookiePid;
      try {
        if (!room.game) ensureBots(room);
      } catch {
        // Bot refill must never break the socket path.
      }
    } else {
      seatId = null;
    }
  }

  socket.roomId = roomId;
  socket.pid = seatId;
  room.sockets.add(socket);

  try {
    socket.send(JSON.stringify({ type: "hello", roomId: room.id, ticks, players: room.sockets.size }));
  } catch {
    // Ignore send failures on a socket that is already gone.
  }
  emitState(room);
  emitPresence(room);

  socket.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== "string") return;
    if (msg.type === "ping") {
      try {
        socket.send(JSON.stringify({ type: "pong", ticks, at: Date.now() }));
      } catch {
        // Ignore send failures.
      }
      return;
    }
    if (msg.type === "tap") {
      const tapPid = socket.pid;
      if (!tapPid) return;
      if (!room.game) return;
      let counted = false;
      try {
        counted = tryTempoTap(room, tapPid, Date.now());
      } catch {
        return;
      }
      if (counted) {
        emitState(room);
        emitEvent(room, "tap", { playerId: tapPid });
      }
      return;
    }
    if (msg.type === "start") {
      try {
        if (!room.game) startGame(room);
        emitState(room);
      } catch {
        // Duplicate starts and start failures never crash the socket.
      }
      return;
    }
  });

  socket.on("close", () => {
    try {
      room.sockets.delete(socket);
    } catch {
      // Ignore bookkeeping failures on close.
    }
    try {
      emitPresence(room);
    } catch {
      // Notify must never throw on close.
    }
    const held = socket.pid;
    if (!held) return;
    const seat = room.seats.find((s) => s.id === held);
    if (!seat || seat.isBot) return;
    if (hasOpenSocketFor(room, held)) return;
    const pending = room.releaseTimers.get(held);
    if (pending) {
      try {
        clearTimeout(pending);
      } catch {
        // Ignore timer failures.
      }
    }
    const timer = setTimeout(() => {
      room.releaseTimers.delete(held);
      try {
        if (hasOpenSocketFor(room, held)) return;
        const index = room.seats.findIndex((s) => s.id === held);
        if (index !== -1) {
          room.seats.splice(index, 1);
          try {
            if (!room.game) ensureBots(room);
          } catch {
            // Bot refill must never break the release path.
          }
          emitState(room);
        }
      } catch {
        // A bad room must never throw the release path.
      }
    }, DEAD_SOCKET_RELEASE_MS);
    timer.unref?.();
    room.releaseTimers.set(held, timer);
  });
});

setInterval(() => {
  ticks += 1;
  for (const room of rooms.values()) {
    try {
      if (!room.game) continue;
      const before = room.game.getState();
      if (before.state === "lobby" || before.state === "finished") continue;
      const beforeState = before.state;
      const beforeHolder = before.holderIndex;
      room.game.advanceTicks(1);
      let after = room.game.getState();
      if (after.state === "passing" && after.ticks % 4 === 0) {
        try {
          const bots = botIdsFromGame(after.players);
          if (bots.length > 0) {
            const pick = bots[Math.floor(after.ticks / 4) % bots.length];
            try {
              room.game.tap(pick);
            } catch {
              // A rejected auto-tap never breaks the live loop.
            }
            try {
              after = room.game.getState();
            } catch {
              // Keep the pre-tap snapshot on read failure.
            }
          }
        } catch {
          // Auto-taps never break the live loop.
        }
      }
      const isLive = after.state === "passing" || after.state === "stopped" || after.state === "revealed";
      const justFinished = after.state === "finished" && beforeState !== "finished";
      if (isLive || justFinished) emitState(room);
      if (after.state === "passing" && beforeState === "passing" && after.holderIndex !== beforeHolder) {
        emitEvent(room, "pass");
      } else if (beforeState === "passing" && after.state === "stopped") {
        emitEvent(room, "stop");
      } else if (beforeState === "stopped" && after.state === "revealed") {
        emitEvent(room, "reveal");
      } else if (after.state === "finished" && beforeState !== "finished") {
        emitEvent(room, "finish");
      }
    } catch {
      // One bad room must never throw the authoritative loop.
    }
  }
  broadcast({ type: "tick", ticks });
}, TICK_MS).unref?.();

// Unconnected seats older than 60s never connected and holding no open socket
// are dropped. Bots never expire; seats that once connected are owned by the
// 15s dead-socket release instead. Never release while a socket is open.
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    try {
      if (!room.sockets) room.sockets = new Set();
      let removed = false;
      for (const seat of [...room.seats]) {
        if (seat.isBot) continue;
        if (seat.connectedAt) continue;
        if (!seat.createdAt) continue;
        if (now - seat.createdAt <= UNCONNECTED_SEAT_EXPIRY_MS) continue;
        if (hasOpenSocketFor(room, seat.id)) continue;
        const index = room.seats.findIndex((s) => s.id === seat.id);
        if (index !== -1) {
          room.seats.splice(index, 1);
          removed = true;
        }
      }
      if (removed) {
        try {
          if (!room.game) ensureBots(room);
        } catch {
          // Bot refill must never break the sweeper.
        }
        emitState(room);
        emitPresence(room);
      }
    } catch {
      // One bad room must never throw the sweeper.
    }
  }
}, SWEEP_INTERVAL_MS).unref?.();
