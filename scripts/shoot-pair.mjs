// Captures the SAME room in two ISOLATED browser contexts (separate cookie
// jars), so the screenshots show two genuinely different players sharing one
// server-owned state. One context = one human.
// Usage: node scripts/shoot-pair.mjs <outA.png> <outB.png> <url> [w] [h] [waitMs]
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WebSocket } from "ws";

const [, , outA, outB, url, w = "1440", h = "900", waitMs = "4000"] = process.argv;
const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const port = 9700 + Math.floor(Math.random() * 200);
const profile = mkdtempSync(path.join(tmpdir(), "shootpair-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = spawn(
  CHROME,
  [
    "--headless=new",
    "--disable-gpu",
    "--hide-scrollbars",
    "--no-first-run",
    "--no-default-browser-check",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    `--window-size=${w},${h}`,
    "about:blank",
  ],
  { stdio: "ignore" },
);

async function json(p, init) {
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}${p}`, init);
      if (r.ok) return await r.json();
    } catch {}
    await sleep(150);
  }
  throw new Error(`devtools never answered ${p}`);
}

function dial(wsUrl) {
  const ws = new WebSocket(wsUrl, { perMessageDeflate: false });
  const ready = new Promise((res, rej) => {
    ws.once("open", res);
    ws.once("error", rej);
  });
  let id = 0;
  const pending = new Map();
  ws.on("message", (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const mid = ++id;
      pending.set(mid, resolve);
      ws.send(JSON.stringify({ id: mid, method, params }));
    });
  return { ws, ready, send };
}

let browser, a, b;
try {
  const version = await json("/json/version");
  browser = dial(version.webSocketDebuggerUrl);
  await browser.ready;

  const ctxA = await browser.send("Target.createBrowserContext");
  const ctxB = await browser.send("Target.createBrowserContext");
  const tA = await browser.send("Target.createTarget", { url, browserContextId: ctxA.result.browserContextId });
  const tB = await browser.send("Target.createTarget", { url, browserContextId: ctxB.result.browserContextId });

  const list = await json("/json/list");
  const find = (id) => list.find((t) => t.id === id);

  async function attach(targetId) {
    for (let i = 0; i < 40; i++) {
      const t = find(targetId);
      if (t?.webSocketDebuggerUrl) {
        const p = dial(t.webSocketDebuggerUrl);
        await p.ready;
        await p.send("Page.enable");
        await p.send("Runtime.enable");
        return p;
      }
      await sleep(200);
      Object.assign(list, await json("/json/list"));
    }
    throw new Error("target never exposed a debugger url");
  }

  a = await attach(tA.result.targetId);
  b = await attach(tB.result.targetId);

  await sleep(Number(waitMs));

  // One page starts the round; the other must see it via its own socket.
  await a.send("Runtime.evaluate", {
    expression: `(() => { const el = document.querySelector('#start-btn'); if (!el) return 'missing'; el.click(); return 'clicked'; })()`,
    returnByValue: true,
  });
  await sleep(3000);

  for (const [p, out, label] of [
    [a, outA, "A"],
    [b, outB, "B"],
  ]) {
    const info = await p.send("Runtime.evaluate", {
      expression:
        "document.getElementById('status').textContent + ' | ' + document.getElementById('presence').textContent + ' | room=' + document.getElementById('room-code').textContent + ' | me=' + (document.querySelector('.seat.is-self .seat-name') || {}).textContent + ' | button=' + document.getElementById('start-btn').textContent",
      returnByValue: true,
    });
    console.log(`page ${label}: ${info.result?.result?.value}`);
    const shot = await p.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(out, Buffer.from(shot.result.data, "base64"));
    console.log(`wrote ${out}`);
  }
} finally {
  try { a?.ws.close(); } catch {}
  try { b?.ws.close(); } catch {}
  try { browser?.ws.close(); } catch {}
  chrome.kill();
}
