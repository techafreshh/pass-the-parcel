import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";

const BASE_PORT = 38400 + (process.pid % 1000);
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

test("client round static contract: stage, parcel, reveal, controls, tokens", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const js = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const css = readFileSync(new URL("../public/style.css", import.meta.url), "utf8");

  for (const token of ['id="start-btn"', 'id="tap-btn"', 'class="parcel"', "data-holder", "reveal-card"]) {
    assert.ok(html.includes(token), `index.html must contain ${token}`);
  }
  assert.ok(html.includes('id="stage"'), "index.html must contain the stage wrapper");
  assert.ok(html.includes('id="ring"'), "index.html must keep the ring");
  assert.ok(!html.includes("<style"), "index.html must not contain inline <style>");
  assert.ok(!html.includes("<script>"), "index.html must not contain inline <script>");

  for (const token of ["data-holder", "reveal-card", "/api/rooms/", "/start", "/tap", '"start"', '"tap"', "3000"]) {
    assert.ok(js.includes(token), `app.js must contain ${token}`);
  }
  assert.ok(js.includes("credentials"), "app.js must send credentials for start/tap");

  for (const token of [
    "--ease-settle",
    "420ms",
    "240ms",
    ".parcel",
    ".reveal-card",
    "--ease-hop",
    "prefers-reduced-motion",
  ]) {
    assert.ok(css.includes(token), `style.css must contain ${token}`);
  }
});

test("live parcel hops without /step: holderIndex changes within 5s", async (t) => {
  const { base } = await startServer(t);
  const roomId = await createAndStart(base);
  const first = await (await fetch(`${base}/api/rooms/${roomId}`)).json();
  const firstHolder = first.holderIndex;
  const deadline = Date.now() + 5000;
  let last = first;
  let hopped = false;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    const res = await fetch(`${base}/api/rooms/${roomId}`);
    assert.equal(res.status, 200);
    last = await res.json();
    if (last.holderIndex !== firstHolder) {
      hopped = true;
      break;
    }
  }
  assert.ok(hopped, `parcel never hopped in 5s: ${JSON.stringify(last)}`);
});

test("live reveal is reachable via /step and exits 12 ticks later", async (t) => {
  const { base } = await startServer(t);
  const roomId = await createAndStart(base);

  async function step(ticks) {
    const res = await fetch(`${base}/api/rooms/${roomId}/step`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ticks }),
    });
    assert.equal(res.status, 200);
    return res.json();
  }

  let snap = await (await fetch(`${base}/api/rooms/${roomId}`)).json();
  let guard = 0;
  while (snap.state !== "revealed" && snap.state !== "finished" && guard < 30) {
    guard += 1;
    snap = await step(6);
  }
  assert.equal(snap.state, "revealed", `never reached revealed: ${JSON.stringify(snap)}`);
  assert.ok(snap.holder, `revealed payload must carry holder: ${JSON.stringify(snap)}`);
  assert.equal(typeof snap.layers, "number", `revealed payload must carry numeric layers: ${JSON.stringify(snap)}`);

  const after = await step(12);
  assert.notEqual(after.state, "revealed", `reveal must exit after 12 ticks: ${JSON.stringify(after)}`);
});

test("client audio static contract: synth only, no files, mute toggle", () => {
  const js = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  for (const token of ["AudioContext", "createOscillator", "Mute"]) {
    assert.ok(js.includes(token), `app.js must contain ${token}`);
  }
  for (const token of [".mp3", ".wav", "localStorage"]) {
    assert.ok(!js.includes(token), `app.js must not contain ${token}`);
  }
});
