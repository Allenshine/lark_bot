import { DatabaseSync } from "node:sqlite";
import { Feishu } from "../src/feishu.js";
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
    case "check-read": {
      if (sid || rest.length)
        throw Error("本检查只读取配置创建者的私聊验收卡，无需传参");
      const owners = (process.env.ADMIN_IDS || "")
        .split(",")
        .map((x) => x.trim());
      if (!owners[0] || owners.length !== 1)
        throw Error("需要唯一的配置管理员");
      const database = new DatabaseSync(
        resolve(liveDirectory(process.env), "state.sqlite"),
        { readOnly: true },
      );
      let card;
      try {
        const row = database
          .prepare(
            "SELECT body FROM objects WHERE category='probe' AND json_extract(body,'$.dm')=1 AND json_extract(body,'$.owner')=? ORDER BY updated DESC LIMIT 1",
          )
          .get(owners[0]);
        card = row && JSON.parse(row.body);
      } finally {
        database.close();
      }
      if (!card?.mid || !card.chat) throw Error("请先完成私聊验收卡发送");
      const api = new Feishu(process.env);
      try {
        const result = await api.request(
          "/im/v1/messages/" + encodeURIComponent(card.mid),
        );
        return {
          readable: !!result.items?.some(
            (x) =>
              x.message_id === card.mid &&
              x.chat_id === card.chat &&
              !x.deleted &&
              x.body?.content,
          ),
        };
      } catch (e) {
        return { readable: false, code: e.feishuCode || "unavailable" };
      }
    }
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
        "用法 npm run ops -- diagnostics | check-read | check --to-owner | health | sessions | jobs | usage | nodes | runs | queue | dead | trace [会话] [搜索词] | wake 会话 消息 | stop 会话 | cancel 会话 任务 | retry 会话 轮次 | replay 事件",
      );
  }
}
try {
  console.log(JSON.stringify(await execute(), null, 2));
} catch (err) {
  console.error(clean(err.message));
  process.exitCode = 1;
}
