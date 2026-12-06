import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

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

async function createAndStart(base) {
  const created = await fetch(`${base}/api/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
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

test('step with ticks:"NaN" is 400 JSON, never 500', async (t) => {
  const base = await startServer(t);
  const roomId = await createAndStart(base);
  const res = await fetch(`${base}/api/rooms/${roomId}/step`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ticks: "NaN" }),
  });
  assert.equal(res.status, 400);
  assert.notEqual(res.status, 500);
  const text = await res.text();
  assert.ok(text.includes('"error"'), `expected "error" in body, got: ${text}`);
});

test("2MB body is 400/413 JSON and server stays alive", async (t) => {
  const base = await startServer(t);
  const big = JSON.stringify({ blob: "x".repeat(2 * 1024 * 1024) });
  const res = await fetch(`${base}/api/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: big,
  });
  assert.ok(res.status === 400 || res.status === 413, `expected 400/413, got ${res.status}`);
  assert.notEqual(res.status, 500);
  const text = await res.text();
  assert.ok(text.includes('"error"'), `expected "error" in body, got: ${text.slice(0, 200)}`);
  const ctype = res.headers.get("content-type") ?? "";
  assert.ok(ctype.includes("application/json"), `expected JSON content-type, got: ${ctype}`);
  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
  const hbody = await health.json();
  assert.equal(hbody.ok, true);
});

test("unknown route and unknown tap are 404 JSON with JSON content-type", async (t) => {
  const base = await startServer(t);
  const nope = await fetch(`${base}/nope-unknown-xyz`);
  assert.equal(nope.status, 404);
  const nopeText = await nope.text();
  assert.ok(nopeText.includes('"error"'), `expected "error" in body, got: ${nopeText}`);
  assert.ok(
    (nope.headers.get("content-type") ?? "").includes("application/json"),
    `expected JSON content-type, got: ${nope.headers.get("content-type")}`,
  );

  const tap = await fetch(`${base}/api/rooms/zzzzzz/tap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(tap.status, 404);
  const tapText = await tap.text();
  assert.ok(tapText.includes('"error"'), `expected "error" in body, got: ${tapText}`);
  assert.ok(
    (tap.headers.get("content-type") ?? "").includes("application/json"),
    `expected JSON content-type, got: ${tap.headers.get("content-type")}`,
  );
});

test("malformed raw JSON is 400 JSON, never 500", async (t) => {
  const base = await startServer(t);
  const roomId = await createAndStart(base);
  const res = await fetch(`${base}/api/rooms/${roomId}/step`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: '{"ticks":',
  });
  assert.equal(res.status, 400);
  assert.notEqual(res.status, 500);
  const text = await res.text();
  assert.ok(text.includes('"error"'), `expected "error" in body, got: ${text}`);
});
