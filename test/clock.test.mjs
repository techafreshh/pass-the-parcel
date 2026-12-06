import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

const BASE_PORT = 33400 + (process.pid % 1000);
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

async function createAndStart(base, payload = {}) {
  const created = await fetch(`${base}/api/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert.equal(created.status, 201);
  const { roomId } = await created.json();
  const started = await fetch(`${base}/api/rooms/${roomId}/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(started.status, 200);
  return roomId;
}

async function step(base, roomId, payload) {
  return fetch(`${base}/api/rooms/${roomId}/step`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

test("step 2000 finishes the round with a winner", async (t) => {
  const base = await startServer(t);
  const roomId = await createAndStart(base);
  const res = await step(base, roomId, { ticks: 2000 });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.state, "finished");
  assert.ok(body.winner, `expected winner, got: ${JSON.stringify(body)}`);
});

test("step 6 moves the parcel or stops/reveals", async (t) => {
  const base = await startServer(t);
  const roomId = await createAndStart(base);
  const beforeRes = await fetch(`${base}/api/rooms/${roomId}`);
  assert.equal(beforeRes.status, 200);
  const before = await beforeRes.json();
  const res = await step(base, roomId, { ticks: 6 });
  assert.equal(res.status, 200);
  const after = await res.json();
  const moved = after.holderIndex !== before.holderIndex;
  const halted = after.state === "stopped" || after.state === "revealed";
  assert.ok(moved || halted, `expected hop or stop, got: ${JSON.stringify(after)}`);
});

test("unknown room step is 404, bad ticks are 400 never 500", async (t) => {
  const base = await startServer(t);
  const unknown = await step(base, "zzzzzz", { ticks: 10 });
  assert.equal(unknown.status, 404);
  const unknownText = await unknown.text();
  assert.ok(unknownText.includes('"error"'), `expected "error" in 404 body, got: ${unknownText}`);

  const roomId = await createAndStart(base);
  for (const bad of [{ ticks: "NaN" }, { ticks: 0 }, { ticks: 2001 }, {}, { ticks: 1.5 }]) {
    const res = await step(base, roomId, bad);
    assert.equal(res.status, 400, `payload ${JSON.stringify(bad)} got ${res.status}`);
    assert.notEqual(res.status, 500);
    const text = await res.text();
    assert.ok(text.includes('"error"'), `expected "error" in 400 body, got: ${text}`);
  }
});

test("live clock advances a passing room without /step", async (t) => {
  const base = await startServer(t);
  const roomId = await createAndStart(base);
  const firstRes = await fetch(`${base}/api/rooms/${roomId}`);
  assert.equal(firstRes.status, 200);
  const first = await firstRes.json();
  const deadline = Date.now() + 4000;
  let changed = false;
  let last = first;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    const res = await fetch(`${base}/api/rooms/${roomId}`);
    assert.equal(res.status, 200);
    last = await res.json();
    if (
      last.ticks !== first.ticks ||
      last.holderIndex !== first.holderIndex ||
      last.state !== first.state
    ) {
      changed = true;
      break;
    }
  }
  assert.ok(changed, `room never advanced on its own: ${JSON.stringify(last)}`);
});
