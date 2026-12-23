import { existsSync } from "node:fs";
import { readFile, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { openStore, clean } from "../src/store.js";
import { settings } from "../src/settings.js";
import { grant, revoke } from "../src/bot-api.js";

process.umask(0o077);
for (const f of [".env.local", ".env"])
  if (existsSync(f)) process.loadEnvFile(f);
const config = settings(process.env);
const [action, first, second, ...rest] = process.argv.slice(2);
const key = join(config.root, "client.key");
const enc = encodeURIComponent;
async function manage() {
  const db = openStore(config.root);
  try {
    if (action === "revoke") {
      revoke(db, (await readFile(key, "utf8")).trim());
      await unlink(key);
      return "本机客户端令牌已撤销";
    }
    if (!first || !second || !config.ADMIN_IDS.includes(first))
      throw Error("请输入本应用已配置的管理员和允许访问的群 ID");
    if (existsSync(key)) throw Error("已有客户端令牌，请先撤销");
    const secret = grant(db, first, {
      chats: second.split(","),
      write: rest.includes("--write"),
    });
    try {
      await writeFile(key, secret, { flag: "wx", mode: 0o600 });
    } catch (err) {
      revoke(db, secret);
      throw err;
    }
    return "已在本机签发 24 小时令牌，存放在 " + key;
  } finally {
    db.close();
  }
}
async function execute() {
  if (["grant", "revoke"].includes(action)) return manage();
  let path, data;
  const base = "conversations/" + enc(first);
  switch (action) {
    case "me":
      path = "me";
      break;
    case "chats":
      path = "chats?query=" + enc(first || "");
      break;
    case "list":
      path = "chats/" + enc(first) + "/conversations";
      break;
    case "info":
      path = base;
      break;
    case "messages":
    case "records":
      path = base + "/" + action + "?cursor=" + enc(second || "");
      break;
    case "status":
      path = base + "/messages/" + enc(second);
      break;
    case "wait":
      path =
        base + "/replies?wait=25" + (second ? "&after=" + enc(second) : "");
      break;
    case "send":
    case "topic":
      path =
        action === "send"
          ? base + "/messages"
          : "chats/" + enc(first) + "/topics";
      data = {
        text: [second, ...rest].join(" "),
        idempotencyKey: process.env.REQUEST_ID,
      };
      break;
    default:
      throw Error(
        "可用命令 grant、revoke、me、chats、list、info、messages、records、send、topic、status、wait",
      );
  }
  const token = process.env.BOT_TOKEN || (await readFile(key, "utf8")).trim();
  const res = await fetch(
    "http://127.0.0.1:" + config.PORT + "/api/bot/" + path,
    {
      method: data ? "POST" : "GET",
      redirect: "error",
      signal: AbortSignal.timeout(30000),
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: data && JSON.stringify(data),
    },
  );
  const result = await res.json();
  if (!res.ok) throw Error(result.message || result.error);
  return result;
}
execute()
  .then((result) => console.log(JSON.stringify(result, null, 2)))
  .catch((e) => {
    console.error(clean(e.message));
    process.exitCode = 1;
  });
