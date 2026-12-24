import { liveDirectory } from "../src/settings.js";
import { backup, DatabaseSync } from "node:sqlite";
import { cp, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve, join } from "node:path";

process.umask(0o077);
for (const f of [".env.local", ".env"])
  if (existsSync(f)) process.loadEnvFile(f);
const name = process.argv.includes("--demo") ? "playground" : "live";
const base = resolve(process.env.DATA_DIR || ".runtime");
const from = name === "live" ? liveDirectory(process.env) : join(base, name);
const source = join(from, "state.sqlite");
if (!existsSync(source)) throw Error("未找到状态库");
const out = join(base, "backups", name + "-" + Date.now());
await mkdir(out, { recursive: true, mode: 0o700 });
const origin = new DatabaseSync(source, { readOnly: true });
try {
  const dest = join(out, "state.sqlite");
  await backup(origin, dest);
  const copy = new DatabaseSync(dest, { readOnly: true });
  const status = copy.prepare("PRAGMA integrity_check").get().integrity_check;
  copy.close();
  if (status !== "ok") throw Error("备份未通过 SQLite 完整性校验");
  const files = join(from, "files");
  if (existsSync(files))
    await cp(files, join(out, "files"), {
      recursive: true,
      dereference: false,
      filter: (from) => !from.endsWith(".lock"),
    });
  await writeFile(
    join(out, "manifest.json"),
    JSON.stringify(
      { snapshot: new Date().toISOString(), database: "state.sqlite", status },
      null,
      2,
    ),
  );
  console.log("备份完成 " + out);
} finally {
  origin.close();
}
