import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

const BASE_PORT = 35400 + (process.pid % 1000);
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

test("fresh room shows self plus three named bot cousins", async (t) => {
  const base = await startServer(t);
  const created = await fetch(`${base}/api/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(created.status, 201);
  const made = await created.json();
  const res = await fetch(`${base}/api/rooms/${made.roomId}`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.players.length, 4);
  const bots = body.players.filter((p) => p.bot === true);
  assert.equal(bots.length, 3);
  assert.deepEqual(
    bots.map((p) => p.name).sort(),
    ["Mabel", "Theo", "Wren"],
  );
  for (const bot of bots) {
    assert.ok(!("pid" in bot), `bot must omit pid: ${JSON.stringify(bot)}`);
  }
  assert.equal(body.seats.length, 1);
  const humans = body.players.filter((p) => p.bot !== true);
  assert.equal(humans.length, 1);
  assert.equal(humans[0].pid, humans[0].id);
});

test("solo room with bots finishes on step 2000 with a human winner", async (t) => {
  const base = await startServer(t);
  const created = await fetch(`${base}/api/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(created.status, 201);
  const { roomId, playerId } = await created.json();
  const started = await fetch(`${base}/api/rooms/${roomId}/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(started.status, 200);
  const res = await fetch(`${base}/api/rooms/${roomId}/step`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ticks: 2000 }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.state, "finished");
  assert.equal(body.winner, playerId);
});

test("seats-vs-players split: bots carry no pid, humans do", async (t) => {
  const base = await startServer(t);
  const created = await fetch(`${base}/api/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(created.status, 201);
  const { roomId } = await created.json();
  const body = await (await fetch(`${base}/api/rooms/${roomId}`)).json();
  assert.ok(!body.players.some((p) => "pid" in p && p.bot === true));
  const humans = body.players.filter((p) => p.bot !== true);
  assert.equal(humans.length, 1);
  assert.equal(body.seats.length, 1);
});

test("bot tap is eligible and six humans leave zero bots", async (t) => {
  const base = await startServer(t);
  const created = await fetch(`${base}/api/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(created.status, 201);
  const { roomId } = await created.json();
  const lobby = await (await fetch(`${base}/api/rooms/${roomId}`)).json();
  const botId = lobby.players.find((p) => p.bot === true).id;
  const started = await fetch(`${base}/api/rooms/${roomId}/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(started.status, 200);
  const tap = await fetch(`${base}/api/rooms/${roomId}/tap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ playerId: botId }),
  });
  assert.equal(tap.status, 200);

  const created2 = await fetch(`${base}/api/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(created2.status, 201);
  const { roomId: room2 } = await created2.json();
  for (let i = 0; i < 5; i += 1) {
    const res = await fetch(`${base}/api/rooms/${room2}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.ok(res.status >= 200 && res.status < 300, `join ${i} got ${res.status}`);
  }
  const full = await (await fetch(`${base}/api/rooms/${room2}`)).json();
  assert.equal(full.seats.length, 6);
  assert.equal(full.players.filter((p) => p.bot === true).length, 0);
  const over = await fetch(`${base}/api/rooms/${room2}/join`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(over.status, 409);
});
