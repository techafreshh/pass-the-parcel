// Drive headless Chrome over CDP so screenshots can include *interaction*.
// Usage: node scripts/shoot.mjs <out.png> <width> <height> [click:sel|wait:ms|eval:js ...]
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WebSocket } from "ws";

const [, , out, w = "1440", h = "960", ...argvSteps] = process.argv;
const steps = process.env.SHOOT_STEPS ? JSON.parse(process.env.SHOOT_STEPS) : argvSteps;
const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const port = 9300 + Math.floor(Math.random() * 400);
const profile = mkdtempSync(path.join(tmpdir(), "shoot-"));
const url = process.env.SHOOT_URL || "http://127.0.0.1:8888/";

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function devtools(pathname, init) {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}${pathname}`, init);
      if (r.ok) return await r.json();
    } catch {}
    await sleep(150);
  }
  throw new Error("devtools never came up");
}

let ws;
try {
  await devtools("/json/version");
  const target = await devtools(`/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
  ws = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false });
  await new Promise((res, rej) => {
    ws.once("open", res);
    ws.once("error", rej);
  });

  let id = 0;
  const pending = new Map();
  const events = [];
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    } else if (msg.method) events.push(msg.method);
  });
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const mid = ++id;
      pending.set(mid, resolve);
      ws.send(JSON.stringify({ id: mid, method, params }));
    });

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Network.enable");
  ws.on("message", (raw) => {
    const m = JSON.parse(raw.toString());
    if (!m.method) return;
    if (/websocket|exception|console/i.test(m.method)) {
      const p = m.params ?? {};
      const detail =
        m.method === "Network.webSocketCreated" || m.method === "Network.webSocketWillSendHandshakeRequest"
          ? JSON.stringify({ url: p.url, request: p.request?.url, headers: p.request?.headers })
          : p.errorMessage ?? p.exceptionDetails?.exception?.description ?? p.type ?? p.response?.status ?? "";
      console.log(`[${m.method}] ${String(detail).slice(0, 300)}`);
    }
  });
  await send("Page.navigate", { url });
  for (let i = 0; i < 120 && !events.includes("Page.loadEventFired"); i++) await sleep(100);
  await sleep(900);

  for (const step of steps) {
    const [kind, ...rest] = step.split(":");
    const arg = rest.join(":");
    if (kind === "wait") await sleep(Number(arg));
    else if (kind === "click") {
      await send("Runtime.evaluate", {
        expression: `(() => { const el = document.querySelector(${JSON.stringify(arg)}); if (!el) return "missing"; el.click(); return "clicked"; })()`,
        returnByValue: true,
      });
      await sleep(500);
    } else if (kind === "eval") {
      const r = await send("Runtime.evaluate", { expression: arg, awaitPromise: true, returnByValue: true });
      console.log("eval:", JSON.stringify(r.result?.result?.value ?? r.result ?? r));
      await sleep(300);
    }
  }

  const shot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  writeFileSync(out, Buffer.from(shot.result.data, "base64"));
  console.log(`wrote ${out}`);
} finally {
  try { ws?.close(); } catch {}
  chrome.kill();
}
