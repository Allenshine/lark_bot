import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { fixture } from "./fixtures.js";
import { snapshot } from "../scripts/project.js";
import { catalog } from "../src/actions.js";
import { postSummary } from "../src/typography.js";
test("a fixed revision exposes only selected regular text, ignores dirty files, symlinks, hidden files and credentials", async (t) => {
  const { config } = await fixture(t);
  const dir = join(config.root, "repo");
  mkdirSync(join(dir, "src"), { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: dir });
  git("init", "-q");
  const write = (path, text) => writeFileSync(join(dir, path), text);
  write("outside.md", "not in selected tree");
  write("src/.local.md", "hidden");
  write("src/auth.js", 'const password = "doNotPublishThisValue"');
  write("src/version.ts", "export const releaseDay = 17");
  symlinkSync("../outside.md", join(dir, "src/link.md"));
  git("add", "--all");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=fixture@example.org",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "fixture",
  );
  write("src/version.ts", "changed");
  const { files, commit } = snapshot(dir, ["src"]);
  assert.equal(commit, git("rev-parse", "HEAD").toString().trim());
  assert.deepEqual(
    [...files],
    [["src/version.ts", "export const releaseDay = 17"]],
  );
  assert.throws(() => snapshot(dir, [".."]));
});
test("read tools and project commands share access for allowed roles without inheriting unrelated topics", async (t) => {
  const { engine, db, send } = await fixture(t);
  const p = engine.projects;
  const data = {
    name: "garden",
    commit: "a".repeat(40),
    scopes: ["team"],
    files: new Map([
      ["guide.md", "采摘日期为周二。"],
      ["garden.ts", "const pickingDay = 17;"],
    ]),
  };
  assert.throws(() => p.install(data));
  await send("/project");
  p.install(data);
  const info = () =>
    postSummary(db.list("demo").find((x) => x.type === "post").body);
  await send("/project search pickingDay", { user: "guest" });
  assert.match(info(), /garden\.ts#L1/);
  await send("/project read garden guide.md", { user: "guest" });
  assert.match(info(), /周二/);
  assert.equal(p.search("team/a", "采摘日期").length, 0);
  assert.throws(() => p.read("else", "garden", "guide.md"));
  assert.throws(() => p.read("team", "garden", "../guide.md"));
  p.install({ ...data, scopes: ["team/*"] });
  const kit = catalog(
    engine,
    { sid: "team/a", speaker: "guest" },
    new AbortController().signal,
    () => {},
    true,
  );
  const call = {
    name: "read_project",
    args: { project: "garden", path: "guide.md" },
  };
  assert.match(await kit.invoke(call), /周二/);
  assert.equal(p.search("team2/a", "采摘日期").length, 0);
  p.install({ ...data, files: new Map([["new.md", "采摘日期为周五"]]) });
  assert.throws(() => p.read("team", "garden", "guide.md"));
  assert.equal(p.search("team", "pickingDay").length, 0);
  await assert.rejects(kit.invoke(call));
  p.remove("garden");
  assert.deepEqual(p.list("team"), []);
  assert.equal(db.first("select count(*) n from project_hits").n, 0);
});
import { branchTips, snapshots } from "../scripts/project.js";
import { projectCommand } from "../src/projects.js";
import { modelContext } from "../src/retrieval.js";
import { response } from "./fixtures.js";

test("project versions use committed local refs, collapse shared ancestors, and isolate commands, roles and follow-ups", async (t) => {
  const turns = [];
  const { engine, send, db, config } = await fixture(
    t,
    async ({ messages }) => {
      turns.push(modelContext(messages));
      return response("ok");
    },
  );
  const dir = join(config.root, "orchard");
  mkdirSync(dir);
  const git = (...args) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  const commit = (day) => {
    writeFileSync(join(dir, "fruit.js"), "const pickingDay = " + day + ";");
    git("add", "fruit.js");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=fixture@example.org",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "test",
    );
  };
  commit(11);
  git("branch", "release");
  const old = git("rev-parse", "HEAD");
  commit(24);
  git("switch", "-q", "release");
  const tips = branchTips(dir, ["main", "release"], 2);
  assert.deepEqual(
    tips.map((v) => v.refs),
    [["main"], ["main~1", "release"]],
  );
  assert.throws(() => branchTips(dir, ["../bad"], 1));
  assert.throws(() => branchTips(dir, ["main"], 11));
  assert.throws(() => branchTips(dir, ["main", "gone"]));
  const p = engine.projects;
  const o = { root: "topic", thread: "1", user: "guest" };
  await send("/context", o);
  const data = {
    name: "orchard",
    scopes: ["team/topic"],
    revisions: snapshots(dir, ["fruit.js"], tips),
  };
  p.install(data);
  const query = (arg) => projectCommand(p, "team/topic", arg);
  assert.match(query("history orchard"), /main~1, release/);
  assert.match(query("read orchard fruit.js"), /24;/);
  assert.match(query("read orchard@" + old.slice(0, 8) + " fruit.js"), /11;/);
  assert.match(query("search orchard@main~1 pickingDay"), /11;/);
  assert.match(
    query("diff orchard release main fruit.js"),
    /-1 const pickingDay = 11;[\s\S]*\+1 const pickingDay = 24;/,
  );
  assert.throws(() => query("read orchard@bad fruit.js"));
  assert.throws(() => projectCommand(p, "team", "history orchard"));
  assert.equal(p.search("team/else", "orchard@release pickingDay").length, 0);
  await send("请查 orchard@release 的 pickingDay", o);
  await send("那 pickingDay 呢？", o);
  assert.equal(turns.length, 2);
  for (const ctx of turns) {
    assert.match(ctx.references[0].excerpt, /11;/);
    assert.doesNotMatch(JSON.stringify(ctx.references), /24;/);
  }
  await send("那 orchard@main 呢？", o);
  assert.match(turns.at(-1).references[0].excerpt, /24;/);
  await send("查询 orchard@invalid 的 pickingDay", o);
  assert.equal(turns.length, 3);
  assert.match(db.list("run")[0].answer, /无法确定/);
  p.install({ ...data, revisions: data.revisions.slice(0, 1) });
  assert.throws(() => query("read orchard@release fruit.js"));
  assert.equal(db.first("SELECT COUNT(*) n FROM project_files").n, 1);
  p.remove("orchard");
  assert.equal(db.first("SELECT COUNT(*) n FROM project_hits").n, 0);
});
import { sourcePlan, syncProjects } from "../scripts/project.js";
import { watchProjects } from "../src/project-watch.js";
import { setTimeout as sleep } from "node:timers/promises";

test("project tracking follows committed branch tips in a child, marks stale reads and never restores revoked access", async (t) => {
  const { engine, config, db } = await fixture(t);
  const dir = join(config.root, "data");
  mkdirSync(dir);
  const git = (...args) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  function commit(value) {
    writeFileSync(join(dir, "orchard.md"), value);
    git("add", "orchard.md");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=fixture@example.org",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "test",
    );
  }
  commit("pickingDay is Monday");
  engine.session({ sid: "team", chat: "team" });
  const p = engine.projects;
  const name = "fruit";
  const paths = ["orchard.md"];
  assert.throws(() => sourcePlan(dir, paths, undefined, 1));
  const tracking = sourcePlan(dir, paths, ["main"], 1);
  const record = {
    name,
    scopes: ["team"],
    tracking,
    revisions: snapshots(dir, paths, branchTips(dir, ["main"])),
  };
  p.install(record);
  const generation = db.get("projectTracking", name).generation;
  const read = () => p.read("team", "fruit@main", "orchard.md");
  writeFileSync(join(dir, "orchard.md"), "dirty");
  assert.equal(syncProjects(p, name)[0].state, "current");
  assert.match(read().excerpt, /Monday/);
  commit("pickingDay is Tuesday");
  const stop = watchProjects(db, config.root, 100);
  try {
    for (let i = 0; i < 120 && !read().excerpt.includes("Tuesday"); i++)
      await sleep(50);
    assert.match(read().excerpt, /Tuesday/);
  } finally {
    stop();
  }
  assert.throws(() => p.install({ ...record, expected: generation }), /授权/);
  assert.match(read().excerpt, /Tuesday/);
  assert.ok(!JSON.stringify(p.list("team")).includes(dir));
  git("branch", "-m", "other");
  assert.equal(syncProjects(p, name)[0].state, "stale");
  assert.equal(read().stale, true);
  assert.match(projectCommand(p, "team", "search pickingDay"), /同步失败/);
  git("branch", "-m", "main");
  assert.equal(syncProjects(p, name)[0].state, "current");
  assert.equal(read().stale, undefined);
  const latest = db.get("projectTracking", name).generation;
  p.remove(name);
  assert.throws(() => p.install({ ...record, expected: latest }), /授权/);
  assert.deepEqual(syncProjects(p), []);
  assert.throws(read);
  p.install(record);
  p.install({ ...record, tracking: undefined });
  assert.deepEqual(syncProjects(p), []);
  assert.equal(db.first("SELECT COUNT(*) n FROM project_files").n, 1);
});
