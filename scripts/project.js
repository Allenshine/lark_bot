import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { liveDirectory, validAppId } from "../src/settings.js";
import { openStore, clean } from "../src/store.js";
import { Projects } from "../src/projects.js";

const supported =
  /\.(?:md|mdx|rst|txt|js|jsx|ts|tsx|py|go|java|kt|rb|c|cpp|h|rs|swift|vue|css|html|sql|sh|mjs)$/i;
const excluded =
  /(?:^|\/)(?:\.|dist\/|build\/|vendor\/|node_modules\/|coverage\/)|(?:secret|credential|password|private[._-]?key|\.min\.|\.config\.|(?:^|\/)(?:settings|config|env)\.)/i;
export function snapshot(dir, paths, ref = "HEAD") {
  if (
    !paths.length ||
    paths.some(
      (p) =>
        !p ||
        p.startsWith("/") ||
        p.split("/").some((t) => !t || t === "." || t === ".."),
    )
  )
    throw Error("请明确列出允许读取的目录或文件");
  const git = (args, opts = {}) =>
    execFileSync("git", ["--no-replace-objects", "-C", resolve(dir), ...args], {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
      ...opts,
    });
  const commit = git([
    "rev-parse",
    "--verify",
    "--end-of-options",
    ref + "^{commit}",
  ]).trim();
  const files = new Map(),
    selected = [];
  let total = 0;
  for (const record of git(["ls-tree", "-r", "-l", "-z", commit]).split("\0")) {
    const m = /^100(?:644|755) blob ([\da-f]+)\s+(\d+)\t(.+)$/.exec(record);
    if (!m) continue;
    const [, oid, size, path] = m;
    if (
      !paths.some((p) => path === p || path.startsWith(p + "/")) ||
      excluded.test(path) ||
      !supported.test(path) ||
      !/^[-\p{L}\p{N}_.\/@+]+$/u.test(path) ||
      Number(size) > 256 * 1024
    )
      continue;
    total += Number(size);
    if (total > 16 * 1024 * 1024 || selected.length >= 3000)
      throw Error("请缩小范围，每个项目最多 16 MiB 或 3000 个文件");
    selected.push({ oid, path, size: Number(size) });
  }
  if (!selected.length) throw Error("没有可导入的文本文件");
  const data = git(["cat-file", "--batch"], {
    input: selected.map((f) => f.oid + "\n").join(""),
    encoding: null,
  });
  let offset = 0;
  for (const { oid, path, size } of selected) {
    const end = data.indexOf(10, offset);
    if (data.subarray(offset, end).toString() !== oid + " blob " + size)
      throw Error("Git 对象读取不完整");
    const text = data.subarray(end + 1, end + 1 + size).toString("utf8");
    offset = end + size + 2;
    if (
      text.includes("\0") ||
      text.includes("\ufffd") ||
      /-----BEGIN [^\n]*PRIVATE KEY-----|(?:api[_-]?key|secret|authorization|password|token)\s*[:=]\s*["'][\w-]{12,}["']/i.test(
        text,
      )
    )
      continue;
    if (text.split("\n").some((line) => line.length > 1600)) continue;
    files.set(path, clean(text, text.length + 2048));
  }
  return { commit, files };
}
function main() {
  process.umask(0o077);
  for (const f of [".env.local", ".env"])
    if (existsSync(f)) process.loadEnvFile(f);
  if (!validAppId(process.env.FEISHU_APP_ID)) throw Error("请先接入应用");
  const [op, name, dir, ...paths] = process.argv.slice(2);
  const db = openStore(liveDirectory(process.env));
  try {
    const projects = new Projects(db);
    if (op === "remove" && name) return projects.remove(name);
    if (op !== "import" || !name || !dir)
      throw Error(
        "用法 npm run project -- import 名称 仓库路径 文件或子目录...",
      );
    const scopes = (process.env.PROJECT_SCOPES || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const result = projects.install({
      name,
      scopes,
      description: process.env.PROJECT_DESCRIPTION,
      ...snapshot(dir, paths, process.env.PROJECT_REF || "HEAD"),
    });
    console.log(JSON.stringify(result));
  } finally {
    db.close();
  }
}
if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  try {
    main();
  } catch (e) {
    console.error(
      e.status ? "无法读取本地 Git 提交，请检查路径和版本" : e.message,
    );
    process.exitCode = 1;
  }
}
