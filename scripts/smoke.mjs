import { WebSocket } from "ws";
const ws = new WebSocket("ws://localhost:8888/ws");
const seen = [];
ws.on("message", (d) => seen.push(JSON.parse(d.toString())));
ws.on("open", () => setTimeout(() => ws.send(JSON.stringify({ type: "ping" })), 500));
setTimeout(() => {
  const kinds = seen.map((m) => m.type);
  console.log("messages:", kinds.join(" > "));
  const hello = seen.find((m) => m.type === "hello");
  const pong = seen.find((m) => m.type === "pong");
  const ticks = seen.filter((m) => m.type === "tick");
  console.log("hello ticks:", hello?.ticks, "| pong:", pong ? "yes" : "no", "| tick count:", ticks.length);
  process.exit(0);
}, 2600);
