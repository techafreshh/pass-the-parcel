import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { WebSocketServer } from "ws";
import { createRoom, TICK_MS } from "./game.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, "../../public");
const PORT = Number(process.env.PORT || 8888);

const MAX_SEATS = 6;
const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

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
    if (part.slice(0, index).trim() === "pid") return decodeURIComponent(part.slice(index + 1).trim());
  }
  return null;
}

function seatList(room) {
  return room.seats.map((seat) => ({ id: seat.id, name: seat.name, isBot: seat.isBot }));
}

// Flat public shape: `state` is always a string so probes can read it back.
function publicState(room) {
  const base = {
    roomId: room.id,
    layers: room.layers,
    players: seatList(room),
    seats: seatList(room),
  };
  if (!room.game) {
    return { ...base, state: "lobby", ticks: 0, holder: null, winner: null };
  }
  const snap = room.game.getState();
  return {
    ...base,
    state: snap.state,
    ticks: snap.ticks,
    holderIndex: snap.holderIndex,
    holder: snap.holder,
    stopTick: snap.stopTick,
    layers: snap.layers,
    winner: snap.winner,
    interval: snap.interval,
  };
}

function bad(res, status, message) {
  return res.status(status).json({ error: message });
}

const app = express();
const startedAt = Date.now();
let ticks = 0;

// JSON bodies only. Parser failures are mapped to typed 400s below, never 500s.
app.use(express.json({ limit: "2mb", strict: true }));

app.get("/api/health", (_req, res) => {
  let seats = 0;
  for (const room of rooms.values()) seats += room.seats.length;
  res.json({
    ok: true,
    rooms: rooms.size,
    seats,
    ticks,
    uptimeMs: Date.now() - startedAt,
    instance: process.env.HOSTNAME ?? "local",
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
  const room = { id: roomId, seed, layers, seats: [], game: null, createdAt: Date.now() };
  rooms.set(roomId, room);
  const playerId = `p-${newId(6)}`;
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
  if (room.seats.length >= MAX_SEATS) return bad(res, 409, "room is full");
  let playerId = `p-${newId(6)}`;
  while (room.seats.some((seat) => seat.id === playerId)) playerId = `p-${newId(6)}`;
  const name = typeof input.name === "string" && input.name.trim() !== "" ? input.name.trim() : playerId;
  room.seats.push({ id: playerId, name, isBot: false });
  res.setHeader("Set-Cookie", `pid=${encodeURIComponent(playerId)}; Path=/; Max-Age=31536000; SameSite=Lax`);
  return res.json({ playerId, state: "lobby", ...publicState(room) });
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
  // The pure core needs at least 2 players; pad a solo table with bot seats
  // so the public seat list always matches the real ring.
  for (let n = 1; room.seats.length < 2; n += 1) {
    let botId = `bot-${n}`;
    while (room.seats.some((seat) => seat.id === botId)) botId += "-x";
    room.seats.push({ id: botId, name: botId, isBot: true });
  }
  try {
    room.game = createRoom({
      seed: room.seed,
      players: room.seats.map((seat) => ({ id: seat.id, isBot: seat.isBot })),
      layers: room.layers,
    });
    room.game.start();
  } catch (err) {
    room.game = null;
    return bad(res, 400, err instanceof Error ? err.message : "cannot start room");
  }
  return res.json({ roomId: room.id, ...publicState(room) });
});

app.post("/api/rooms/:id/tap", (req, res) => {
  const room = rooms.get(req.params.id);
  if (!room) return bad(res, 404, "unknown room");
  if (!room.game || room.game.getState().state !== "passing") {
    return bad(res, 409, "room is not passing");
  }
  const body = req.body ?? {};
  if (body !== null && typeof body !== "object") return bad(res, 400, "body must be a JSON object");
  const input = typeof body === "object" && !Array.isArray(body) ? body : null;
  if (!input) return bad(res, 400, "body must be a JSON object");
  const playerId = typeof input.playerId === "string" ? input.playerId : getPid(req);
  if (!playerId) return bad(res, 400, "playerId is required");
  if (!room.seats.some((seat) => seat.id === playerId)) {
    return bad(res, 400, "unknown player");
  }
  room.game.tap(playerId);
  return res.json({ roomId: room.id, ...publicState(room) });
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
  room.game.advanceTicks(ticksToAdvance);
  return res.json({ roomId: room.id, ...publicState(room) });
});

app.use(express.static(publicDir));

// Unknown routes are typed JSON 404s, never 500s.
app.use((req, res) => {
  res.status(404).json({ error: `not found: ${req.method} ${req.path}` });
});

// Body-parser failures (malformed JSON, oversized bodies) are 400s, never 500s.
app.use((err, _req, res, _next) => {
  if (err && (err.type === "entity.parse.failed" || err.status === 400)) {
    return bad(res, 400, "malformed JSON body");
  }
  if (err && err.type === "entity.too.large") {
    return bad(res, 400, "body too large");
  }
  return bad(res, 400, "bad request");
});

const server = app.listen(PORT, () => {
  console.log(`pass-the-parcel listening on ${PORT}`);
});

const wss = new WebSocketServer({ server, path: "/ws" });

function broadcast(payload) {
  const data = JSON.stringify(payload);
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(data);
  }
}

wss.on("connection", (socket) => {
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
});

setInterval(() => {
  ticks += 1;
  for (const room of rooms.values()) {
    try {
      if (!room.game) continue;
      if (room.game.getState().state === "lobby") continue;
      if (room.game.getState().state === "finished") continue;
      room.game.advanceTicks(1);
    } catch {
      // One bad room must never throw the authoritative loop.
    }
  }
  broadcast({ type: "tick", ticks });
}, TICK_MS).unref?.();
