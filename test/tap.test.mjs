import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { WebSocket } from "ws";

const BASE_PORT = 36400 + (process.pid % 1000);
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
  const pid = pidOf(res);
  assert.ok(pid, "create must set pid cookie");
  return { roomId: body.roomId, pid, body };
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
  return pid;
}

async function fillToSix(base, roomId, firstPid) {
  const pids = [firstPid];
  for (let i = 0; i < 5; i += 1) {
    pids.push(await joinRoom(base, roomId));
  }
  const lobby = await (await fetch(`${base}/api/rooms/${roomId}`)).json();
  assert.equal(lobby.seats.length, 6);
  assert.equal(lobby.players.filter((p) => p.bot === true).length, 0);
  return pids;
}

async function startRoom(base, roomId) {
  const res = await fetch(`${base}/api/rooms/${roomId}/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.state, "passing");
  return body;
}

function tapWithCookie(base, roomId, pid, payload) {
  return fetch(`${base}/api/rooms/${roomId}/tap`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Cookie: `pid=${encodeURIComponent(pid)}`,
    },
    body: JSON.stringify(payload ?? {}),
  });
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("lobby tap returns 409 with error", async (t) => {
  const { base } = await startServer(t);
  const { roomId, pid } = await createRoom(base, {});
  const res = await tapWithCookie(base, roomId, pid, { playerId: pid });
  assert.equal(res.status, 409);
  const text = await res.text();
  assert.ok(text.includes('"error"'), `expected "error" in 409 body, got: ${text}`);
});

test("double tap within 300ms is rate limited to identical passInterval", async (t) => {
  const { base } = await startServer(t);
  const { roomId, pid } = await createRoom(base, {});
  const pids = await fillToSix(base, roomId, pid);
  await startRoom(base, roomId);
  const me = pids[0];
  const first = await tapWithCookie(base, roomId, me, {});
  assert.equal(first.status, 200);
  const b1 = await first.json();
  assert.equal(typeof b1.passInterval, "number");
  assert.equal(b1.passInterval, b1.interval);
  const second = await tapWithCookie(base, roomId, me, {});
  assert.equal(second.status, 200);
  const b2 = await second.json();
  assert.equal(b2.passInterval, b1.passInterval);
  assert.equal(b2.interval, b1.interval);
});

test("four spaced taps floor the interval at 2", async (t) => {
  const { base } = await startServer(t);
  const { roomId, pid } = await createRoom(base, {});
  const pids = await fillToSix(base, roomId, pid);
  const started = await startRoom(base, roomId);
  assert.equal(started.passInterval, 6);
  assert.equal(started.interval, 6);
  for (let i = 0; i < 4; i += 1) {
    if (i > 0) await sleep(650);
    const res = await tapWithCookie(base, roomId, pids[i], {});
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.passInterval, body.interval);
  }
  const cur = await (await fetch(`${base}/api/rooms/${roomId}`)).json();
  assert.equal(cur.passInterval, 2);
  assert.equal(cur.interval, 2);
});

test("ws tap broadcasts a tap event and a rapid second tap is silent", async (t) => {
  const { base, port } = await startServer(t);
  const { roomId, pid } = await createRoom(base, {});
  await startRoom(base, roomId);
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
  const tr = track(ws);
  await waitOpen(ws);
  await tr.waitFor((m) => m.type === "state", 2000, "initial state");
  tr.messages.length = 0;
  ws.send(JSON.stringify({ type: "tap" }));
  const evt = await tr.waitFor(
    (m) => m.type === "event" && m.kind === "tap",
    2000,
    "tap event",
  );
  assert.equal(evt.kind, "tap");
  const tapsBefore = tr.messages.filter((m) => m.type === "event" && m.kind === "tap").length;
  assert.equal(tapsBefore, 1);
  ws.send(JSON.stringify({ type: "tap" }));
  await sleep(700);
  const tapsAfter = tr.messages.filter((m) => m.type === "event" && m.kind === "tap").length;
  assert.equal(tapsAfter, 1);
});
