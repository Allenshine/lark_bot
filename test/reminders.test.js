import { test } from "node:test";
import assert from "node:assert/strict";
import { parseReminder } from "../src/reminders.js";
import { fixture } from "./fixtures.js";
const parse = (text) =>
  parseReminder(text, Date.parse("2026-05-14T12:00:00+08:00"), "Asia/Shanghai");
test("natural reminders handle local time, weekdays, Chinese numerals and month boundaries", () => {
  assert.equal(parse("请帮我两分钟后提醒我开会").delay, "2分钟");
  assert.equal(
    parse("明天下午三点半提醒我写周报").at,
    "2026-05-15T07:30:00.000Z",
  );
  assert.equal(parse("工作日9:20提醒我站会").cron, "20 9 * * 1-5");
  assert.equal(parse("每周三下午五点提醒我看报表").cron, "0 17 * * 3");
  assert.equal(parse("每天上午十一点十五分提醒我喝水").cron, "15 11 * * *");
  assert.equal(parse("8:30提醒我出门").at, "2026-05-15T00:30:00.000Z");
  assert.throws(() => parse("今天早上9点提醒我开会"));
  assert.throws(() => parse("24:99提醒我开会"));
  assert.equal(parse("这条消息里提到明天9点提醒我"), undefined);
  assert.throws(
    () =>
      parseReminder(
        "明天2:30提醒我起床",
        Date.parse("2026-03-07T08:00:00Z"),
        "America/New_York",
      ),
    /不存在/,
  );
});
test("a direct reminder never asks a provider to guess whether it was scheduled or whether to repeat", async (t) => {
  const { send, engine, db } = await fixture(t, async () => {
    throw Error("unexpected model call");
  });
  await send("10秒后提醒我喝水", { thread: "t", root: "focus" });
  const row = db.list("job")[0];
  assert.equal(row.direct, true);
  assert.match(db.list("run")[0].answer, /一次提醒/);
  await engine.jobs.poll(row);
  await engine.drain();
  assert.equal(db.list("run")[0].answer, "⏰ 提醒你，喝水");
  assert.equal(db.list("run")[0].sid, "team/focus");
  assert.equal(db.get("job", row.id).active, false);
  assert.equal(db.list("job").length, 1);
  assert.equal(db.totals().length, 0);
});
