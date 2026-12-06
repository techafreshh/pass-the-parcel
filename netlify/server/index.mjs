import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { WebSocketServer } from "ws";

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, "../../public");
const PORT = Number(process.env.PORT || 8888);

const app = express();
const startedAt = Date.now();
let ticks = 0;

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    ticks,
    uptimeMs: Date.now() - startedAt,
    instance: process.env.HOSTNAME ?? "local",
  });
});

app.use(express.static(publicDir));

const server = app.listen(PORT, () => {
  console.log(`pass-the-parcel listening on ${PORT}`);
});

const wss = new WebSocketServer({ server, path: "/ws" });

function broadcast(payload) {
  const data = JSON.stringify(payload);
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(data);
  }
}

wss.on("connection", (socket) => {
  socket.send(JSON.stringify({ type: "hello", ticks, players: wss.clients.size }));
  broadcast({ type: "presence", players: wss.clients.size });

  socket.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.type === "ping") {
      socket.send(JSON.stringify({ type: "pong", ticks, at: Date.now() }));
    }
  });

  socket.on("close", () => {
    broadcast({ type: "presence", players: wss.clients.size });
  });
});

setInterval(() => {
  ticks += 1;
  broadcast({ type: "tick", ticks });
}, 1000).unref?.();
