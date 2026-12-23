import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixtures.js";
import { consoleServer } from "../src/control.js";

test("database batches commit together and a failed statement leaves prior state in place", async (t) => {
  const { engine, dest } = await fixture(t);
  const d = engine.databases;
  d.create(dest, "tasks");
  const query = (sql, bind) => d.exec(dest.sid, "tasks", sql, bind);
  await query(
    "create table items(name text primary key, done integer); insert into items values('first',0)",
  );
  await query("insert into items values (?,?)", ["准备上线", 1]);
  const version = d.get(dest.sid, "tasks").version;
  await assert.rejects(
    query("update items set done=5; insert into items values('first',1)"),
  );
  const result = await query("select done from items order by done");
  assert.deepEqual(result.results[0].values, [[0], [1]]);
  assert.equal(result.version, version);
  await assert.rejects(query("select 1;select 2", [1]));
  await assert.rejects(query("pragma table_info(items)"));
  await assert.rejects(d.exec("other", "tasks", "select 1"));
});
test("independent callers serialize writes, owner controls membership and deletion requires current version", async (t) => {
  const { engine, dest, send } = await fixture(t);
  const d = engine.databases;
  assert.equal(await send("/sql create stats"), "command");
  const query = (sql) => d.exec(dest.sid, "stats", sql);
  await query("create table nums(n integer); insert into nums values(0)");
  await Promise.all(
    Array.from({ length: 4 }, () => query("update nums set n=n+1")),
  );
  assert.equal((await query("select * from nums")).results[0].values[0][0], 4);
  assert.equal(
    await send("/sql exec stats select * from nums", { user: "guest" }),
    "rejected",
  );
  assert.equal(await send("/sql admin stats add guest"), "command");
  assert.equal(
    await send("/sql exec stats select * from nums", { user: "guest" }),
    "command",
  );
  assert.equal(
    await send("/sql admin stats add unknown", { user: "guest" }),
    "rejected",
  );
  assert.throws(() => d.remove(dest, "stats", 0));
  d.remove(dest, "stats", d.get(dest.sid, "stats").version);
  assert.equal(d.list(dest.sid).length, 0);
});
test("a database secret only authorizes that database and fails after rotation, revocation or deletion", async (t) => {
  const { engine, db, dest } = await fixture(t);
  const ctrl = consoleServer(engine),
    base = await ctrl.listen();
  t.after(() => ctrl.close());
  const d = engine.databases;
  d.create(dest, "days");
  d.create(dest, "hours");
  const api = async (path, key, data) =>
    fetch(base + "/api/db/" + path, {
      method: data ? "POST" : "GET",
      headers: {
        authorization: "Bearer " + key,
        "content-type": "application/json",
      },
      body: data ? JSON.stringify(data) : undefined,
    });
  const { token } = await (await api("days/token", ctrl.secret, {})).json();
  assert.ok(token);
  assert.equal((await api("days", token)).status, 200);
  assert.equal((await api("hours", token)).status, 401);
  assert.equal((await api("days/token", token, {})).status, 405);
  const result = await (
    await api("days/exec", token, { sql: "select ? as test", params: ["ok"] })
  ).json();
  assert.equal(result.results[0].values[0][0], "ok");
  const updated = d.rotate(dest, "days");
  assert.equal((await api("days", token)).status, 401);
  assert.equal((await api("days", updated)).status, 200);
  d.rotate(dest, "days", true);
  assert.equal((await api("days", updated)).status, 401);
  const old = d.rotate(dest, "days");
  const record = d.get(dest.sid, "days");
  d.remove(dest, "days", record.version);
  d.create(dest, "days");
  assert.equal((await api("days", old)).status, 401);
  assert.ok(!JSON.stringify(db.trace()).includes(token));
});
