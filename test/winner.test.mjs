import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { WebSocket } from "ws";
import { DECK, cardFor, createRoom } from "../netlify/server/game.mjs";

const BASE_PORT = 39400 + (process.pid % 1000);
let portSeq = 0;

async function startServer(t) {
  const port = BASE_PORT + (portSeq += 1) * 11;
  const base = `http://127.0.0.1:${port}`;
  const child = spawn("node", ["netlify/server/index.mjs"], {
    env: { ...process.env, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    try {
      child.kill("SIGTERM");
    } catch {
      // already exited
    }
  });
  const deadline = Date.now() + 5000;
  let lastErr = null;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`server exited early with code ${child.exitCode}`);
    }
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) {
        const body = await res.json();
        assert.equal(body.ok, true);
        return { base, port };
      }
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // ignore
  }
  throw new Error(`server on ${port} never became ready: ${lastErr}`);
}

function pidOf(res) {
  if (typeof res.headers.getSetCookie === "function") {
    for (const cookie of res.headers.getSetCookie()) {
      const m = cookie.match(/(?:^|;\s*)pid=([^;]*)/);
      if (m) return decodeURIComponent(m[1]);
    }
  }
  const raw = res.headers.get("set-cookie") ?? "";
  const m = raw.match(/pid=([^;]*)/);
  return m ? decodeURIComponent(m[1]) : null;
}

function track(ws) {
  const messages = [];
  const waiters = new Set();
  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    messages.push(msg);
    for (const w of [...waiters]) {
      let ok = false;
      try {
        ok = w.pred(msg);
      } catch {
        ok = false;
      }
      if (ok) {
        waiters.delete(w);
        clearTimeout(w.timer);
        w.resolve(msg);
      }
    }
  });
  function waitFor(pred, timeoutMs, label) {
    const found = messages.find((m) => {
      try {
        return pred(m);
      } catch {
        return false;
      }
    });
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(entry);
        reject(new Error(`timed out waiting for ${label}`));
      }, timeoutMs);
      const entry = { pred, resolve, timer };
      waiters.add(entry);
    });
  }
  return { messages, waitFor };
}

function waitOpen(ws, timeoutMs = 3000) {
  if (ws.readyState === 1) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for ws open")), timeoutMs);
    ws.once("open", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

test("prize is the last deck card on every snapshot", () => {
  assert.ok(Array.isArray(DECK) && DECK.length >= 2, "deck must hold treats plus a grand prize");
  const room = createRoom({ seed: 42, players: ["ann", "ben"], layers: 3 });
  assert.equal(room.getState().prize, DECK[DECK.length - 1].card);
  room.start();
  assert.equal(room.getState().prize, DECK[DECK.length - 1].card);
});

test("final reveal of any layer count names the last card", () => {
  const last = DECK[DECK.length - 1];
  for (const total of [1, 2, 3, 5, 9]) {
    assert.equal(cardFor(total - 1, total), last, `total ${total}: final card must be the prize`);
  }
  assert.equal(cardFor(0, 9), DECK[0]);
});

test("stepping a 2-layer room to finished yields two reveals, human winner last", () => {
  const room = createRoom({
    seed: 7,
    players: [
      { id: "bot-1", isBot: true },
      { id: "ella", isBot: false },
    ],
    layers: 2,
  });
  room.start();
  let guard = 0;
  while (room.getState().state !== "finished" && guard < 10) {
    guard += 1;
    room.advanceTicks(2000);
  }
  const snap = room.getState();
  assert.equal(snap.state, "finished");
  assert.equal(snap.reveals.length, 2);
  assert.equal(snap.winner, "ella");
  assert.equal(snap.reveals[1].holder, "ella");
  assert.equal(snap.reveals[1].card, DECK[DECK.length - 1].card);
  assert.ok(Object.isFrozen(snap.reveals), "reveals must be a frozen copy");
});

test("finished room names a human winner with prize and history; reset returns to lobby with full layers", async (t) => {
  const { base } = await startServer(t);
  const created = await fetch(`${base}/api/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ layers: 2 }),
  });
  assert.equal(created.status, 201);
  const made = await created.json();
  const { roomId, playerId } = made;
  const fullLayers = made.layers;

  const started = await fetch(`${base}/api/rooms/${roomId}/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(started.status, 200);

  const stepped = await fetch(`${base}/api/rooms/${roomId}/step`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ticks: 2000 }),
  });
  assert.equal(stepped.status, 200);

  const res = await fetch(`${base}/api/rooms/${roomId}`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.state, "finished");
  assert.equal(typeof body.winner, "string");
  const entry = body.players.find((p) => p.id === body.winner);
  assert.ok(entry, `winner must resolve to a ring entry: ${JSON.stringify(body)}`);
  assert.notEqual(entry.bot, true, "winner must be human when a human is present");
  assert.equal(body.winner, playerId);
  assert.equal(typeof body.prize, "string");
  assert.ok(body.prize.length > 0, "finished state must name the prize");
  assert.ok(Array.isArray(body.reveals) && body.reveals.length > 0, "finished state must carry reveal history");
  assert.equal(body.reveals[body.reveals.length - 1].holder, body.winner);
  assert.equal(body.reveals[body.reveals.length - 1].card, body.prize);

  const reset = await fetch(`${base}/api/rooms/${roomId}/reset`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(reset.status, 200);
  const resetBody = await reset.json();
  assert.ok(["lobby", "passing"].includes(resetBody.state), `reset must return to lobby or passing: ${resetBody.state}`);

  const after = await (await fetch(`${base}/api/rooms/${roomId}`)).json();
  assert.ok(["lobby", "passing"].includes(after.state));
  assert.equal(after.layers, fullLayers, "reset must restore the full layer count");
  assert.equal(after.winner, null);
});

test("reset on an unknown room is 404, an array body is 400", async (t) => {
  const { base } = await startServer(t);
  const unknown = await fetch(`${base}/api/rooms/zzzzzz/reset`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(unknown.status, 404);

  const created = await fetch(`${base}/api/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(created.status, 201);
  const { roomId } = await created.json();
  const bad = await fetch(`${base}/api/rooms/${roomId}/reset`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify([]),
  });
  assert.equal(bad.status, 400);
});

test("ws client receives finish event and a finished state snapshot", async (t) => {
  const { base, port } = await startServer(t);
  const created = await fetch(`${base}/api/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ layers: 1 }),
  });
  assert.equal(created.status, 201);
  const { roomId } = await created.json();
  const joined = await fetch(`${base}/api/rooms/${roomId}/join`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.ok(joined.status >= 200 && joined.status < 300);
  const pid = pidOf(joined);
  assert.ok(pid, "join must set pid cookie");

  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?room=${roomId}`, [], {
    headers: { Cookie: `pid=${encodeURIComponent(pid)}` },
  });
  t.after(() => {
    try {
      if (ws.readyState <= 1) ws.close();
    } catch {
      // ignore close failures
    }
  });
  const tracked = track(ws);
  await waitOpen(ws);
  await tracked.waitFor((m) => m.type === "state", 2000, "initial state");
  tracked.messages.length = 0;

  const started = await fetch(`${base}/api/rooms/${roomId}/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(started.status, 200);

  const stepped = await fetch(`${base}/api/rooms/${roomId}/step`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ticks: 2000 }),
  });
  assert.equal(stepped.status, 200);

  const finish = await tracked.waitFor(
    (m) => m.type === "event" && m.kind === "finish",
    2000,
    "finish event",
  );
  assert.equal(finish.kind, "finish");
  const done = await tracked.waitFor(
    (m) => m.type === "state" && m.state === "finished",
    2000,
    "finished state snapshot",
  );
  assert.equal(done.state, "finished");
  assert.ok(done.winner, "finished snapshot must carry a winner");
});

test("winner static contract: overlay, play again, finish wiring, styles", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const js = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const css = readFileSync(new URL("../public/style.css", import.meta.url), "utf8");

  assert.ok(html.includes("winner"), "index.html must contain the winner overlay");
  assert.ok(html.includes("Play again"), "index.html must contain the Play again button");
  assert.ok(html.includes('id="play-again"'), "index.html must wire the play-again button by id");
  assert.ok(!html.includes("<style"), "index.html must not contain inline <style>");
  assert.ok(!html.includes("<script>"), "index.html must not contain inline <script>");

  assert.ok(js.includes("finish"), "app.js must handle the finish event");
  assert.ok(js.includes("reset"), "app.js must call the reset endpoint");
  assert.ok(js.includes("play-again"), "app.js must wire the play-again button");

  assert.ok(css.includes(".winner"), "style.css must style the winner overlay");
});
