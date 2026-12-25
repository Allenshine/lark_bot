import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { liveDirectory, validAppId } from "../src/settings.js";
import { openStore, clean } from "../src/store.js";
import { Projects } from "../src/projects.js";

const supported =
  /\.(?:md|mdx|rst|txt|js|jsx|ts|tsx|py|go|java|kt|rb|c|cpp|h|rs|swift|vue|css|html|sql|sh|mjs)$/i;
const excluded =
  /(?:^|\/)(?:\.|dist\/|build\/|vendor\/|node_modules\/|coverage\/)|(?:secret|credential|password|private[._-]?key|\.min\.|\.config\.|(?:^|\/)(?:settings|config|env)\.)/i;
function localGit(dir, args, opts = {}) {
  return execFileSync(
    "git",
    ["--no-replace-objects", "-C", resolve(dir), ...args],
    {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      timeout: 30000,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_NO_LAZY_FETCH: "1",
        GIT_TERMINAL_PROMPT: "0",
      },
      stdio: ["pipe", "pipe", "pipe"],
      ...opts,
    },
  );
}
export function branchTips(dir, branches, depth = 1) {
  if (
    !branches.length ||
    branches.length > 8 ||
    !Number.isInteger(depth) ||
    depth < 1 ||
    depth > 10
  )
    throw Error("请指定 1 至 8 个本地分支和 1 至 10 层历史");
  const tips = new Map();
  for (const branch of new Set(branches)) {
    if (
      !/^[a-zA-Z0-9][\w./-]{0,100}$/.test(branch) ||
      /^[\da-f]{8,64}$/i.test(branch)
    )
      throw Error("分支名无效或与提交编号混淆");
    const ref = "refs/heads/" + branch;
    localGit(dir, ["check-ref-format", ref]);
    const head = localGit(dir, ["show-ref", "--verify", "--hash", ref]).trim();
    const commits = localGit(dir, [
      "rev-list",
      "--first-parent",
      "-n",
      String(depth),
      head,
    ])
      .trim()
      .split("\n");
    for (const [i, commit] of commits.entries()) {
      if (!tips.has(commit)) tips.set(commit, []);
      tips.get(commit).push(i === 0 ? branch : branch + "~" + i);
    }
  }
  return [...tips].map(([commit, refs]) => ({ commit, refs }));
}
export function snapshots(dir, paths, tips) {
  let total = 0,
    count = 0;
  return tips.map(({ commit, refs }) => {
    const revision = snapshot(dir, paths, commit);
    count += revision.files.size;
    for (const value of revision.files.values())
      total += Buffer.byteLength(value);
    if (count > 3000 || total > 16 * 1024 * 1024)
      throw Error("多个版本合计超出上限，请减少分支、历史深度或文件范围");
    return { ...revision, refs };
  });
}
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
  const git = (args, opts) => localGit(dir, args, opts);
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
function identity(dir) {
  const root = realpathSync(
    localGit(dir, ["rev-parse", "--show-toplevel"]).trim(),
  );
  if (root !== realpathSync(dir)) throw Error("请指定 Git 仓库根目录");
  const gitDir = realpathSync(
    localGit(dir, ["rev-parse", "--absolute-git-dir"]).trim(),
  );
  return [root, gitDir]
    .map((path) => {
      const { dev, ino } = statSync(path);
      return JSON.stringify([path, dev, ino]);
    })
    .join("|");
}
export function sourcePlan(dir, paths, branches, depth) {
  if (!branches) throw Error("自动跟随需要明确设置 PROJECT_BRANCHES");
  dir = realpathSync(dir);
  return { dir, paths, branches, depth, identity: identity(dir) };
}
export function syncProjects(projects, name) {
  const { db } = projects;
  const plans = name
    ? [db.get("projectTracking", name)].filter(Boolean)
    : db.list("projectTracking", null, -1);
  if (name && !plans.length) throw Error("未启用此项目的自动同步");
  return plans.map((plan) => {
    const { name, generation, dir, paths, branches, depth } = plan;
    const status = (sync) =>
      db.transaction(() => {
        if (db.get("projectTracking", name)?.generation !== generation)
          return false;
        const meta = db.get("project", name);
        if (meta.sync !== sync) db.put("project", name, { ...meta, sync });
        return true;
      });
    try {
      const meta = db.get("project", name);
      if (!meta || identity(dir) !== plan.identity)
        throw Error("项目来源已变更");
      const tips = branchTips(dir, branches, depth);
      const previous = meta.versions.map(({ commit, refs }) => ({
        commit,
        refs,
      }));
      if (JSON.stringify(previous) === JSON.stringify(tips))
        return { name, state: status("tracked") ? "current" : "superseded" };
      const revisions = snapshots(dir, paths, tips);
      if (identity(dir) !== plan.identity) throw Error("项目来源已变更");
      projects.install({
        ...meta,
        revisions,
        tracking: plan,
        expected: generation,
      });
      return { name, state: "updated", commit: tips[0].commit };
    } catch {
      return { name, state: status("stale") ? "stale" : "superseded" };
    }
  });
}
function main() {
  process.umask(0o077);
  const [op, name, dir, ...paths] = process.argv.slice(2);
  const scheduled = op === "--scheduled";
  if (!scheduled) {
    for (const f of [".env.local", ".env"])
      if (existsSync(f)) process.loadEnvFile(f);
    if (!validAppId(process.env.FEISHU_APP_ID)) throw Error("请先接入应用");
  }
  const db = openStore(scheduled ? process.cwd() : liveDirectory(process.env));
  try {
    const projects = new Projects(db);
    if (op === "remove" && name) return projects.remove(name);
    if (op === "sync" || scheduled) {
      const results = syncProjects(projects, name);
      console.log(JSON.stringify(results));
      if (results.some((r) => r.state === "stale")) process.exitCode = 1;
      return;
    }
    if (!["import", "track"].includes(op) || !name || !dir)
      throw Error(
        "用法 npm run project -- import|track 名称 仓库路径 文件或子目录... 或 sync [名称] 或 remove 名称",
      );
    const scopes = (process.env.PROJECT_SCOPES || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const branches = process.env.PROJECT_BRANCHES?.split(",").map((x) =>
      x.trim(),
    );
    if (branches && process.env.PROJECT_REF)
      throw Error("请只指定 PROJECT_BRANCHES 或 PROJECT_REF 中的一种");
    const depth = Number(process.env.PROJECT_DEPTH || 1);
    const tracking =
      op === "track" ? sourcePlan(dir, paths, branches, depth) : undefined;
    const selection = branches
      ? {
          revisions: snapshots(dir, paths, branchTips(dir, branches, depth)),
        }
      : snapshot(dir, paths, process.env.PROJECT_REF || "HEAD");
    const result = projects.install({
      name,
      scopes,
      description: process.env.PROJECT_DESCRIPTION,
      tracking,
      ...selection,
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
