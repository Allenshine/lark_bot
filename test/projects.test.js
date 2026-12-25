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
