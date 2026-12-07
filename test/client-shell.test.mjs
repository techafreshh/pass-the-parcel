import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { WebSocket } from "ws";

const BASE_PORT = 37400 + (process.pid % 1000);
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

test("static serves /, /app.js, /style.css with 200 and correct content-types", async (t) => {
  const { base } = await startServer(t);

  const root = await fetch(`${base}/`);
  assert.equal(root.status, 200);
  assert.ok(
    (root.headers.get("content-type") ?? "").includes("text/html"),
    `GET / content-type was ${root.headers.get("content-type")}`,
  );

  const js = await fetch(`${base}/app.js`);
  assert.equal(js.status, 200);
  assert.ok(
    (js.headers.get("content-type") ?? "").includes("javascript"),
    `GET /app.js content-type was ${js.headers.get("content-type")}`,
  );

  const css = await fetch(`${base}/style.css`);
  assert.equal(css.status, 200);
  assert.ok(
    (css.headers.get("content-type") ?? "").includes("css"),
    `GET /style.css content-type was ${css.headers.get("content-type")}`,
  );
});

test("client source contains the room/join/ws/participants/copy contract", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const js = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const css = readFileSync(new URL("../public/style.css", import.meta.url), "utf8");

  // Shell DOM: no inline style/script, external files plus required ids.
  assert.ok(html.includes('href="/style.css"'), "index.html must link /style.css");
  assert.ok(html.includes('src="/app.js"'), "index.html must load /app.js");
  assert.ok(!html.includes("<style"), "index.html must not contain inline <style>");
  for (const token of ['id="ring"', 'id="presence"', 'id="room-code"', 'id="copy-link"']) {
    assert.ok(html.includes(token), `index.html must contain ${token}`);
  }
  assert.ok(
    html.toLowerCase().includes("open this in a second tab and play against yourself"),
    "index.html must contain the share line",
  );

  // App flow: URL room, create, join with cookie, socket, render, copy.
  for (const token of [
    "?room=",
    "/api/rooms",
    "/join",
    "/ws",
    "searchParams",
    "in the room",
    "clipboard",
    "location.href",
    "credentials",
    "replaceState",
    "400 * 2 ** retry",
  ]) {
    assert.ok(js.includes(token), `app.js must contain ${token}`);
  }
  assert.ok(js.includes("POST"), "app.js must POST to create/join");

  // Regression guard: the socket URL must be resolved by the URL parser. A
  // hand-built proto + "//" + host concatenation has no scheme separator, so
  // the browser reads it as a relative path and every handshake 400s.
  assert.ok(
    js.includes('new URL("/ws", window.location.href)'),
    "app.js must resolve the socket URL against the page",
  );
  assert.ok(
    !/["']\s*\+\s*"\/\/"\s*\+\s*window\.location\.host/.test(js),
    "app.js must not hand-concatenate the socket origin",
  );

  // Styles carry the token subset and the 360px/reduced-motion guards.
  for (const token of ["--bg", "--surface", "--line", "--ink", "--muted", "--ease-hop", "#ring", "#copy-link"]) {
    assert.ok(css.includes(token), `style.css must contain ${token}`);
  }
  assert.ok(css.includes("prefers-reduced-motion"), "style.css must guard reduced motion");
});

test("live flow create->join->GET shows seats and WS presence+state arrive <3000ms", async (t) => {
  const { base, port } = await startServer(t);

  // Fresh browser flow: POST /api/rooms then join, both set pid cookies.
  const created = await fetch(`${base}/api/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(created.status, 201);
  const made = await created.json();
  const roomId = made.roomId;
  assert.match(roomId, /^[a-z0-9]{6}$/);
  const pidCreator = pidOf(created);
  assert.ok(pidCreator, "create must set pid cookie");

  const joined = await fetch(`${base}/api/rooms/${roomId}/join`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.ok(joined.status >= 200 && joined.status < 300, `join got ${joined.status}`);
  const joinBody = await joined.json();
  const pidJoin = pidOf(joined);
  assert.ok(pidJoin, "join must set pid cookie");
  assert.equal(joinBody.playerId, pidJoin);

  // Room shows at least 1 human and a warm 4-seat ring (humans + bots).
  const state = await (await fetch(`${base}/api/rooms/${roomId}`)).json();
  assert.ok((state.seats ?? []).length >= 1, "room must show at least 1 human");
  assert.equal((state.players ?? []).length, 4, "fresh room ring must have 4 players");
  assert.ok(joinBody.playerId, "join must return a playerId");

  // Two tabs on the same room: both sockets see presence 2 and a 4-player state.
  const wsA = connectRoom(port, roomId, pidCreator);
  const wsB = connectRoom(port, roomId, pidJoin);
  t.after(() => closeAll(wsA, wsB));
  const trackA = track(wsA);
  const trackB = track(wsB);
  await Promise.all([waitOpen(wsA), waitOpen(wsB)]);

  const [presenceA, presenceB] = await Promise.all([
    trackA.waitFor((m) => m.type === "presence" && m.players === 2, 3000, "presence 2 on A"),
    trackB.waitFor((m) => m.type === "presence" && m.players === 2, 3000, "presence 2 on B"),
  ]);
  assert.equal(presenceA.players, 2);
  assert.equal(presenceB.players, 2);

  const [stateA, stateB] = await Promise.all([
    trackA.waitFor((m) => m.type === "state" && (m.players ?? []).length === 4, 3000, "state 4 on A"),
    trackB.waitFor((m) => m.type === "state" && (m.players ?? []).length === 4, 3000, "state 4 on B"),
  ]);
  assert.equal(stateA.players.length, 4);
  assert.equal(stateB.players.length, 4);
  assert.ok(
    stateA.players.some((p) => p.pid === pidCreator || p.id === pidCreator),
    "state ring must include the creator seat",
  );
});
