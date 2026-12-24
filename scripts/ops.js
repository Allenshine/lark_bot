import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { liveDirectory } from "../src/settings.js";
import { clean } from "../src/store.js";

for (const f of [".env.local", ".env"])
  if (existsSync(f)) process.loadEnvFile(f);
const [cmd, sid, ...rest] = process.argv.slice(2);
const base = "http://127.0.0.1:" + Number(process.env.PORT || 4317);
const q = new URLSearchParams();
if (sid) q.set("sid", sid);

async function request(route, body) {
  const headers = { "content-type": "application/json" };
  const tokenFile = resolve(liveDirectory(process.env), "control.key");
  let token = process.env.CONTROL_TOKEN;
  if (!token && existsSync(tokenFile))
    token = await readFile(tokenFile, "utf8");
  if (token) headers.authorization = "Bearer " + token.trim();
  headers["x-foreman"] = "demo";
  const res = await fetch(base + route, {
    method: body ? "POST" : "GET",
    headers,
    body: body ? JSON.stringify(body) : undefined,
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  const data = await res.json();
  if (!res.ok) throw Error(data.error);
  return data;
}
async function execute() {
  switch (cmd) {
    case "diagnostics":
      return request("/api/ops/diagnostics");
    case "check":
      if (sid !== "--to-owner" || rest.length)
        throw Error(
          "只读检查请用 diagnostics，确认私发给唯一管理员请用 check --to-owner",
        );
      return request("/api/ops/check", { target: "single-configured-admin" });
    case "health":
      return request("/health");
    case "trace": {
      if (rest.length) q.set("q", rest.join(" "));
      return request("/api/trace?" + q);
    }
    case "dead":
      return request("/api/dead");
    case "replay":
      return request("/api/replay", { key: sid });
    case "stop":
      return request("/api/stop", { sid });
    case "cancel":
      return request("/api/cancel", { sid, id: rest[0] });
    case "retry":
      return request("/api/retry", { sid, id: rest[0] });
    case "wake":
      return request("/api/wake", { sid, text: rest.join(" ") });
    case "sessions":
    case "jobs":
    case "usage":
    case "nodes":
    case "runs":
    case "queue": {
      const state = await request("/api/state?" + q);
      return state[cmd];
    }
    default:
      throw Error(
        "用法 npm run ops -- diagnostics | health | sessions | jobs | usage | nodes | runs | queue | dead | trace [会话] [搜索词] | wake 会话 消息 | stop 会话 | cancel 会话 任务 | retry 会话 轮次 | replay 事件",
      );
  }
}
try {
  console.log(JSON.stringify(await execute(), null, 2));
} catch (err) {
  console.error(clean(err.message));
  process.exitCode = 1;
}
