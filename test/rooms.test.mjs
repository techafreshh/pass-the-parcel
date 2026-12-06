import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

const BASE_PORT = 32400 + (process.pid % 1000);
let portSeq = 0;

function cookiesOf(res) {
  if (typeof res.headers.getSetCookie === "function") {
    return res.headers.getSetCookie().join("; ");
  }
  return res.headers.get("set-cookie") ?? "";
}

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
        return base;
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

async function createRoom(base, payload = {}) {
  const res = await fetch(`${base}/api/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  return res;
}

test("create returns 201 with roomId/state shape and pid cookie", async (t) => {
  const base = await startServer(t);
  const res = await createRoom(base, {});
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.match(body.roomId, /^[a-z0-9]{6}$/);
  assert.equal(typeof body.state, "string");
  const cookies = cookiesOf(res);
  assert.ok(cookies.includes("pid="), `expected pid cookie, got: ${cookies}`);
  // Creator holds a seat immediately; three named bot cousins fill to 4.
  assert.equal((body.seats ?? []).length, 1);
  assert.equal((body.players ?? []).length, 4);
  assert.equal(body.players.filter((p) => p.bot === true).length, 3);
  for (const p of body.players) {
    if (p.bot === true) assert.ok(!("pid" in p), `bot must omit pid: ${JSON.stringify(p)}`);
    else assert.equal(p.pid, p.id);
  }
});

test("get round-trips the created room with 200 and string state", async (t) => {
  const base = await startServer(t);
  const created = await createRoom(base, {});
  assert.equal(created.status, 201);
  const { roomId } = await created.json();
  const res = await fetch(`${base}/api/rooms/${roomId}`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.roomId, roomId);
  assert.equal(typeof body.state, "string");
});

test("five more joins fill six human seats, seventh is 409", async (t) => {
  const base = await startServer(t);
  const created = await createRoom(base, {});
  assert.equal(created.status, 201);
  const made = await created.json();
  const { roomId } = made;
  const ids = [made.playerId];
  for (let i = 0; i < 5; i += 1) {
    const res = await fetch(`${base}/api/rooms/${roomId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.ok(res.status >= 200 && res.status < 300, `join ${i} got ${res.status}`);
    const body = await res.json();
    assert.equal(typeof body.playerId, "string");
    assert.equal(typeof body.state, "string");
    assert.ok(cookiesOf(res).includes("pid="), `join ${i} missing pid cookie`);
    ids.push(body.playerId);
  }
  assert.equal(new Set(ids).size, 6, "playerIds must be distinct");
  const state = await (await fetch(`${base}/api/rooms/${roomId}`)).json();
  assert.equal(state.seats.length, 6);
  assert.equal(state.players.length, 6);
  assert.equal(state.players.filter((p) => p.bot === true).length, 0);
  const full = await fetch(`${base}/api/rooms/${roomId}/join`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(full.status, 409);
  const text = await full.text();
  assert.ok(text.includes('"error"'), `expected "error" in 409 body, got: ${text}`);
});

test("unknown room get returns 404 JSON", async (t) => {
  const base = await startServer(t);
  const res = await fetch(`${base}/api/rooms/zzzzzz`);
  assert.equal(res.status, 404);
  const text = await res.text();
  assert.ok(text.includes('{"error":'), `expected {"error": in body, got: ${text}`);
});

test("unknown room join returns 404 JSON", async (t) => {
  const base = await startServer(t);
  const res = await fetch(`${base}/api/rooms/zzzzzz/join`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(res.status, 404);
  const text = await res.text();
  assert.ok(text.includes('{"error":'), `expected {"error": in body, got: ${text}`);
});

test("join with array body returns 400 JSON", async (t) => {
  const base = await startServer(t);
  const created = await createRoom(base, {});
  assert.equal(created.status, 201);
  const { roomId } = await created.json();
  const res = await fetch(`${base}/api/rooms/${roomId}/join`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify([]),
  });
  assert.equal(res.status, 400);
  const text = await res.text();
  assert.ok(text.includes('"error"'), `expected "error" in 400 body, got: ${text}`);
});

test("get on nonsense ids returns 404 JSON, never 500", async (t) => {
  const base = await startServer(t);
  for (const id of ["abcdefghijklmnop", "%21%21%21", "ZZZZZZ"]) {
    const res = await fetch(`${base}/api/rooms/${id}`);
    assert.equal(res.status, 404, `id ${id} got ${res.status}`);
    assert.ok(res.status !== 500, `id ${id} must never be 500`);
    const text = await res.text();
    assert.ok(text.includes('"error"'), `id ${id}: expected "error" in body, got: ${text}`);
  }
});
