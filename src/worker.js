import { existsSync } from "node:fs";
import { setTimeout as pause } from "node:timers/promises";
import { settings } from "./settings.js";
import { connectWorker } from "./cluster.js";

for (const f of [".env.local", ".env"])
  if (existsSync(f)) process.loadEnvFile(f);
const config = settings(process.env);
const name = process.argv[2];
if (!name || !config.WORKER_TOKEN || !config.AI_KEY)
  throw Error("需要节点名、WORKER_TOKEN 和 AI_KEY");
let delay = 500;
while (true) {
  const socket = connectWorker(
    process.env.WORKER_URL || "ws://127.0.0.1:" + config.PORT,
    name,
    config,
  );
  socket.once("open", () => {
    console.log("节点已连接 " + name);
    delay = 500;
  });
  await new Promise((done) => socket.once("close", done));
  await pause(delay);
  delay = Math.min(delay * 2, 30000);
}
