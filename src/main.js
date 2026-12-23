import { existsSync } from "node:fs";
import { writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { settings, missing } from "./settings.js";
import { openStore, clean } from "./store.js";
import { Feishu } from "./feishu.js";
import { Playground } from "./playground.js";
import { Engine } from "./engine.js";
import { consoleServer } from "./control.js";

process.umask(0o077);
for (const path of [".env.local", ".env"])
  if (existsSync(path)) process.loadEnvFile(path);
const demo = process.argv.includes("--demo");
const doctor = process.argv.includes("--doctor");
async function run() {
  const cfg = settings(process.env, demo);
  const needs = demo ? [] : missing(cfg);
  if (needs.length) {
    console.error(
      "尚缺 " +
        needs.join("、") +
        "。配置 .env 后再启动，或先运行 npm run demo。",
    );
    process.exitCode = 2;
    return;
  }
  const db = openStore(cfg.root);
  const port = demo ? new Playground(db) : new Feishu(cfg);
  if (!demo) await port.identify();
  if (doctor) {
    console.log(demo ? "本地演示环境可用" : "已通过飞书机器人身份校验");
    db.close();
    return;
  }
  const engine = new Engine(cfg, db, port);
  const control = consoleServer(engine);
  const url = await control.listen();
  console.log("控制台 " + url);
  if (!demo && !cfg.CONTROL_TOKEN) {
    const file = join(cfg.root, "control.key");
    await writeFile(file + "." + process.pid, control.secret, {
      flag: "wx",
      mode: 0o600,
    });
    await rename(file + "." + process.pid, file);
    console.log("本机控制台口令已保存到 " + file + "，请勿分享");
  }
  if (demo)
    console.log(
      cfg.local
        ? "模拟飞书，使用本机模型。"
        : "本地演示不会连接飞书或模型服务。",
    );
  const shutdown = async () => {
    await control.close();
    await engine.stop();
    db.close();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  engine.start();
  if (!demo) await port.connect((kind, data) => engine.receive(kind, data));
}
run().catch((err) => {
  console.error(clean(err.message));
  process.exit(1);
});
