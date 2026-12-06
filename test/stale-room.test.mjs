import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";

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

test("app.js carries the stale-room reconnect + party-ended contract", () => {
  const js = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");

  // Reconnect path: exponential backoff retry that re-opens the socket.
  for (const token of ["reconnect", "backoff", "setTimeout", "400 * 2 ** retry"]) {
    assert.ok(js.includes(token), `app.js must contain ${token}`);
  }
  // Gone-room path: explicit overlay copy plus a fresh-room escape hatch.
  for (const token of ["party ended", "New room"]) {
    assert.ok(js.includes(token), `app.js must contain ${token}`);
  }
  // Liveness poll against the same room id with the pid cookie attached.
  assert.ok(js.includes("/api/rooms/"), "app.js must poll /api/rooms/");
  assert.ok(js.includes("credentials"), "app.js must send credentials with the poll/join");
  assert.ok(js.includes("setInterval"), "app.js must poll liveness on an interval");

  // A dropped socket surfaces reconnecting, never an Error screen.
  const statuses = [...js.matchAll(/setStatus\(\s*"([^"]*)"/g)].map((m) => m[1]);
  assert.ok(statuses.includes("reconnecting…"), "app.js must surface reconnecting status");
  for (const text of statuses) {
    assert.ok(!text.includes("Error"), `status text must never render Error, got: ${text}`);
  }
  const overlayTexts = [...js.matchAll(/textContent\s*=\s*"([^"]*)"/g)].map((m) => m[1]);
  for (const text of overlayTexts) {
    assert.ok(!text.includes("Error"), `rendered text must never contain Error, got: ${text}`);
  }

  // The stale room is never silently replaced: no auto-mint on 404.
  assert.ok(!js.includes("fallBackToFreshRoom"), "app.js must not silently mint a fresh room");
});

test("unknown room GET returns 404 JSON shaped like {error:}", async (t) => {
  const base = await startServer(t);
  const res = await fetch(`${base}/api/rooms/zzzzzz`);
  assert.equal(res.status, 404);
  const text = await res.text();
  assert.ok(text.includes('{"error":'), `expected {"error": in body, got: ${text}`);
});
