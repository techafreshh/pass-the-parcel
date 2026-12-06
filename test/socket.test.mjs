import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { WebSocket } from "ws";

const BASE_PORT = 34400 + (process.pid % 1000);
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

async function createRoom(base, payload = {}) {
  const res = await fetch(`${base}/api/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert.equal(res.status, 201);
  const body = await res.json();
  return body.roomId;
}

async function joinRoom(base, roomId) {
  const res = await fetch(`${base}/api/rooms/${roomId}/join`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.ok(res.status >= 200 && res.status < 300, `join got ${res.status}`);
  const body = await res.json();
  const pid = pidOf(res);
  assert.ok(pid, "join must set pid cookie");
  assert.equal(body.playerId, pid);
  return pid;
}

function connectRoom(port, roomId, pid) {
  const headers = pid ? { Cookie: `pid=${encodeURIComponent(pid)}` } : {};
  return new WebSocket(`ws://127.0.0.1:${port}/ws?room=${roomId}`, [], { headers });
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

function closeAll(...sockets) {
  for (const sock of sockets) {
    try {
      if (sock && sock.readyState <= 1) sock.close();
    } catch {
      // ignore close failures
    }
  }
}

test("two ws clients receive pushed state within 2000ms of POST /start", async (t) => {
  const { base, port } = await startServer(t);
  const roomId = await createRoom(base, {});
  const pidA = await joinRoom(base, roomId);
  const pidB = await joinRoom(base, roomId);
  assert.notEqual(pidA, pidB);

  const wsA = connectRoom(port, roomId, pidA);
  const wsB = connectRoom(port, roomId, pidB);
  t.after(() => closeAll(wsA, wsB));
  const trackA = track(wsA);
  const trackB = track(wsB);
  await Promise.all([waitOpen(wsA), waitOpen(wsB)]);

  // Confirm both sockets are attached before starting: each gets an initial
  // lobby state over the socket itself, no HTTP polling for state.
  await trackA.waitFor((m) => m.type === "state", 2000, "initial state A");
  await trackB.waitFor((m) => m.type === "state", 2000, "initial state B");
  trackA.messages.length = 0;
  trackB.messages.length = 0;

  const started = await fetch(`${base}/api/rooms/${roomId}/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(started.status, 200);

  // Both clients must observe a pushed state message within 2000ms of start.
  const [msgA, msgB] = await Promise.all([
    trackA.waitFor((m) => m.type === "state", 2000, "pushed state A"),
    trackB.waitFor((m) => m.type === "state", 2000, "pushed state B"),
  ]);
  assert.equal(typeof msgA.state, "string");
  assert.equal(typeof msgB.state, "string");
});

test("same pid reconnect within 5s keeps seat and restores presence to 2", async (t) => {
  const { base, port } = await startServer(t);
  const roomId = await createRoom(base, {});
  const pidA = await joinRoom(base, roomId);
  const pidB = await joinRoom(base, roomId);

  const before = await (await fetch(`${base}/api/rooms/${roomId}`)).json();
  const seatBefore = (before.seats ?? []).find((s) => s.id === pidA);
  assert.ok(seatBefore, `seat ${pidA} must exist before reconnect`);

  const wsA = connectRoom(port, roomId, pidA);
  const wsB = connectRoom(port, roomId, pidB);
  t.after(() => closeAll(wsA, wsB));
  const trackB = track(wsB);
  await Promise.all([waitOpen(wsA), waitOpen(wsB)]);

  // Wait over the socket (not HTTP polling) until the room reports both
  // sockets present.
  await trackB.waitFor((m) => m.type === "presence" && m.players === 2, 3000, "presence 2 on join");
  trackB.messages.length = 0;

  wsA.close();
  // Give the server a moment to process the close, then re-attach the same
  // pid well inside the 15s dead-socket window.
  await new Promise((r) => setTimeout(r, 300));

  const wsA2 = connectRoom(port, roomId, pidA);
  t.after(() => closeAll(wsA2));
  const trackA2 = track(wsA2);
  await waitOpen(wsA2);

  // Presence must return to 2 on either the surviving or the rejoined socket.
  const presence = await Promise.race([
    trackA2.waitFor((m) => m.type === "presence" && m.players === 2, 3000, "presence 2 after reconnect"),
    trackB.waitFor((m) => m.type === "presence" && m.players === 2, 3000, "presence 2 on survivor"),
  ]);
  assert.equal(presence.players, 2);

  const after = await (await fetch(`${base}/api/rooms/${roomId}`)).json();
  const seatAfter = (after.seats ?? []).find((s) => s.id === pidA);
  assert.ok(seatAfter, `seat ${pidA} must survive reconnect`);
  assert.equal(seatAfter.id, seatBefore.id);
});
