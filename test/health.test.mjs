import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

const BASE_PORT = 33500 + (process.pid % 1000);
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

async function createRoom(base, payload = {}) {
  const res = await fetch(`${base}/api/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert.equal(res.status, 201);
  return res;
}

test("empty server reports zero rooms with full shape", async (t) => {
  const base = await startServer(t);
  const started = Date.now();
  const res = await fetch(`${base}/api/health`);
  const elapsed = Date.now() - started;
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  for (const key of ["ok", "rooms", "seats", "ticks", "uptimeMs"]) {
    assert.ok(key in body, `missing key: ${key}`);
  }
  assert.equal(body.rooms, 0);
  assert.equal(body.seats, 0);
  assert.equal(typeof body.ticks, "number");
  assert.ok(Number.isInteger(body.ticks) && body.ticks >= 0, `ticks must be int >= 0, got ${body.ticks}`);
  assert.equal(typeof body.uptimeMs, "number");
  assert.ok(body.uptimeMs > 0, `uptimeMs must be > 0, got ${body.uptimeMs}`);
  assert.ok(elapsed < 200, `health must be cheap, took ${elapsed}ms`);
});

test("one created room reflects live counts within 2s", async (t) => {
  const base = await startServer(t);
  await createRoom(base, {});
  const started = Date.now();
  const res = await fetch(`${base}/api/health`);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2000, `health after create took ${elapsed}ms`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.rooms, 1);
  assert.ok(body.seats >= 1, `seats must be >= 1, got ${body.seats}`);
  assert.ok(body.uptimeMs > 0, `uptimeMs must be > 0, got ${body.uptimeMs}`);
  assert.equal(typeof body.ok, "boolean");
  assert.equal(typeof body.rooms, "number");
  assert.equal(typeof body.seats, "number");
  assert.equal(typeof body.ticks, "number");
  assert.equal(typeof body.uptimeMs, "number");
});

test("uptime increases and stays cheap", async (t) => {
  const base = await startServer(t);
  // Let the process accrue uptime so monotonicity is observable.
  await new Promise((r) => setTimeout(r, 1100));
  const t0 = Date.now();
  const first = await fetch(`${base}/api/health`);
  const d0 = Date.now() - t0;
  assert.equal(first.status, 200);
  const b0 = await first.json();
  assert.equal(b0.ok, true);
  await new Promise((r) => setTimeout(r, 1000));
  const t1 = Date.now();
  const second = await fetch(`${base}/api/health`);
  const d1 = Date.now() - t1;
  assert.equal(second.status, 200);
  const b1 = await second.json();
  assert.equal(b1.ok, true);
  assert.ok(b1.uptimeMs > b0.uptimeMs, `uptime must grow: ${b0.uptimeMs} -> ${b1.uptimeMs}`);
  assert.ok(d0 < 200, `first health took ${d0}ms`);
  assert.ok(d1 < 200, `second health took ${d1}ms`);
  assert.ok(b1.ticks >= b0.ticks, `ticks must be non-decreasing: ${b0.ticks} -> ${b1.ticks}`);
});
