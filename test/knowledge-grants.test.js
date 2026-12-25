import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, response } from "./fixtures.js";
import { catalog } from "../src/actions.js";
import { modelContext } from "../src/retrieval.js";
import { grantCommand } from "../src/knowledge-grants.js";
import { revisions } from "../src/knowledge-history.js";
const dm = { dm: true, chat: "private" };
const topic = { root: "one", thread: "t", user: "guest" };
const owner = { ...dm, sid: "private", speaker: "owner" };

test("knowledge grants expose a pinned private manual to the chosen topic only and never authorize writes", async (t) => {
  let facts;
  const { engine, db, send } = await fixture(t, async ({ messages }) => {
    facts = modelContext(messages);
    return response("answer");
  });
  await send("/skill 归还手册 | 借用的雨伞请送到山茶柜。", dm);
  const page = db.list("page")[0];
  const id = page.key;
  const grant = "/wiki share " + id + " 1 team/one";
  assert.equal(await send(grant, dm), "rejected");
  await send("/context", topic);
  assert.equal(await send(grant, { ...dm, user: "guest" }), "rejected");
  assert.equal(await send(grant, topic), "rejected");
  assert.equal(await send(grant, dm), "command");
  assert.equal(await send("/skill", topic), "command");
  assert.equal(await send("/skill changed | text", topic), "rejected");
  await send("归还雨伞应该送到哪里？", topic);
  assert.equal(facts.actor, "普通成员");
  assert.match(facts.references[0].excerpt, /山茶柜/);
  const lib = engine.library;
  for (const sid of ["team", "team/two", "other/one"])
    assert.throws(() => lib.read(sid, id));
  const kit = catalog(
    engine,
    { sid: "team/one", speaker: "guest" },
    new AbortController().signal,
    () => {},
    true,
  );
  const read = () => kit.invoke({ name: "read_page", args: { key: id } });
  assert.doesNotMatch(await read(), /private|owner|speaker|origin/);
  await send("/skill 归还手册 | 更新到海棠柜。", dm);
  assert.match(await read(), /山茶柜/);
  assert.throws(() => lib.read("team/one", id, 2));
  assert.equal(revisions(lib, "team/one", id).length, 1);
  assert.throws(() => lib.remove("team/one", id));
  assert.throws(() => lib.restore("team/one", id, 1, "owner"));
  assert.equal(await send(grant, dm), "rejected");
  assert.equal(await send("/wiki share " + id + " 2 team/one", dm), "command");
  assert.match(await read(), /海棠柜/);
  assert.match(await grantCommand(engine, owner, "shares"), /team\/one/);
  assert.equal(await send("/wiki unshare " + id + " team/one", dm), "command");
  await assert.rejects(read());
  assert.deepEqual(lib.directory("team/one"), []);
  assert.deepEqual(lib.search("team/one", "归还手册"), []);
});

test("knowledge grants enforce membership, explicit group reach, removal and cancellation during a membership check", async (t) => {
  const { engine, port, db } = await fixture(t);
  const lib = engine.library;
  engine.session(owner);
  engine.session({ sid: "team", chat: "team" });
  const page = lib.save(
    owner.sid,
    "owner",
    "指南",
    "星海计划",
    "doc",
    "private-reference",
  );
  const share = (target) =>
    grantCommand(engine, owner, "share", page.key, "1", target);
  await assert.rejects(share("*"));
  await assert.rejects(share("private"));
  port.includesMember = async () => false;
  await assert.rejects(share("team"), /群成员/);
  const pending = Promise.withResolvers();
  port.includesMember = () => pending.promise;
  const attempt = share("team");
  await grantCommand(engine, owner, "unshare", page.key, "team");
  pending.resolve(true);
  await assert.rejects(attempt, /发生变化/);
  assert.deepEqual(lib.list("team"), []);
  await share("team");
  assert.equal(lib.list("team/a").length, 0);
  await assert.rejects(share("team/*"), /重叠/);
  await grantCommand(engine, owner, "unshare", page.key, "team");
  await share("team/*");
  assert.equal(lib.list("team/a").length, 1);
  assert.equal(lib.list("team").length, 1);
  assert.doesNotMatch(
    JSON.stringify(lib.list("team")),
    /private-reference|owner/,
  );
  assert.equal(lib.list("team2/a").length, 0);
  await engine.receive("left", { chat_id: "team" });
  db.delete("removed", "team");
  assert.deepEqual(lib.list("team"), []);
  await share("team");
  lib.remove(owner.sid, page.key);
  lib.save(owner.sid, "owner", "指南", "另一版", "doc", "private-reference");
  assert.deepEqual(lib.list("team"), []);
  assert.equal(db.list("grantPending").length, 0);
});
