import test from "node:test";
import assert from "node:assert/strict";
import { fixture, click, message, response } from "./fixtures.js";
import { settings, missing } from "../src/settings.js";
import { cutoff } from "../src/plans.js";
import { Models } from "../src/models.js";

test("user preferences follow a person and sponsorship ends immediately on logout", async (t) => {
  const { send, db, engine, config } = await fixture(
    t,
    async () => response(),
    { personal: new Map([["guest", "test-key"]]) },
  );
  const guest = { user: "guest" };
  await send("/agentplan on", guest);
  await send("/model", guest);
  const p = db.list("panel")[0];
  assert.equal(await engine.click(click(p, "model:1", "owner")), false);
  assert.equal(await engine.click(click(p, "model:1", "guest")), true);
  await send("question", { ...guest, chat: "second" });
  assert.equal(db.list("run")[0].model, config.MODELS[1]);
  assert.equal(db.list("run")[0].payer, "guest");
  await send("another");
  assert.equal(db.list("run")[0].model, config.MODELS[0]);
  assert.equal(db.list("run")[0].payer, "team");
  await send("/sponsor on", guest);
  await send("sponsored");
  assert.equal(db.list("run")[0].payer, "guest");
  assert.equal(db.list("run")[0].model, config.MODELS[1]);
  await send("/agentplan logout", guest);
  await send("unsponsored");
  assert.equal(db.list("run")[0].payer, "team");
  await send("/usage 7d", guest);
  assert.match(JSON.stringify(db.list("demo")[0].body), /个人承担/);
});
test("a team turn accepts another member's clarification with speaker and reaction tracking", async (t) => {
  const ready = Promise.withResolvers(),
    release = Promise.withResolvers();
  const { engine, db } = await fixture(t, async ({ messages }) => {
    if (messages.length === 2) {
      ready.resolve();
      await release.promise;
      return response("earlier");
    }
    return response(JSON.parse(messages.at(-1).content).speaker);
  });
  await engine.message(message("initial"));
  await ready.promise;
  await engine.message(message("reply", { user: "guest", mid: "steer" }));
  release.resolve();
  await engine.drain();
  assert.equal(db.list("run").length, 1);
  assert.equal(db.list("run")[0].answer, "guest");
  assert.equal(db.get("demo", "steer").emoji, "Get");
});
test("clear cancels old prompts, progress and pending recovery but preserves recurring work", async (t) => {
  const { send, db, engine } = await fixture(t, async () => {
    throw Error("failure");
  });
  await send("job");
  const r = db.list("run")[0];
  await send("/sleep 1h once");
  await send("/routine 0 9 * * * repeat");
  await send("/ask 选一个 | A | B");
  const p = db.list("panel")[0];
  await send("/clear");
  assert.equal(engine.jobs.active("team").length, 1);
  assert.equal(engine.jobs.active("team")[0].kind, "cron");
  assert.equal(db.list("snapshot").length, 0);
  assert.equal(db.get("demo", r.mid), null);
  assert.equal(db.get("lastRun", "team"), null);
  assert.equal(engine.retry(r), false);
  assert.equal(await engine.click(click(p, "vote:0")), false);
});
test("model alias validates its own endpoint and never borrows a personal credential", async () => {
  const values = {
    FEISHU_APP_ID: "cli_" + "9".repeat(16),
    FEISHU_APP_SECRET: "demo",
    ADMIN_IDS: "owner",
    MODELS: "alias",
    MODEL_KEY_ONE: "value",
  };
  const alias = (base) =>
    settings({
      ...values,
      MODEL_TARGETS: JSON.stringify({
        alias: { model: "remote", base, key: "MODEL_KEY_ONE" },
      }),
    });
  assert.throws(() => alias("http://example.org"));
  assert.throws(() => alias("https://example.org/?secret=value"));
  const config = alias("http://127.0.0.1:4321/v1");
  assert.deepEqual(missing(config), []);
  await assert.rejects(
    new Models(config).chat({ run: { model: "alias", payer: "owner" } }),
    /个人密钥/,
  );
});
test("usage range honors the configured time zone, including DST transitions", () => {
  const t = Date.parse("2026-03-08T19:30:00Z");
  assert.equal(
    cutoff("today", t, "America/New_York"),
    Date.parse("2026-03-08T05:00:00Z"),
  );
  assert.equal(
    cutoff("period", t, "Asia/Shanghai"),
    Date.parse("2026-02-28T16:00:00Z"),
  );
  assert.equal(cutoff("all", t, "Asia/Shanghai"), 0);
  assert.throws(() => cutoff("annual", t, "Asia/Shanghai"));
});

test("interactive usage separates paid from requested, and stale account cards cannot accept a sponsorship", async (t) => {
  const { send, db, engine } = await fixture(t, async () => response(), {
    personal: new Map([["guest", "private-credential"]]),
    MONTHLY_LIMIT: 9999,
  });
  const opt = { user: "guest" };
  await send("/agentplan", opt);
  const p = db.list("panel")[0];
  assert.equal(p.kind, "account");
  assert.equal(JSON.stringify(p).includes("private-credential"), false);
  assert.equal(
    await engine.click(click(p, "account:0:sponsor", "owner")),
    false,
  );
  assert.equal(
    await engine.click(click(p, "account:0:accept", "guest")),
    false,
  );
  assert.equal(
    await engine.click(click(p, "account:0:sponsor", "guest")),
    true,
  );
  assert.equal(
    await engine.click(click(p, "account:0:accept", "guest")),
    false,
  );
  assert.equal(db.get("session", "team").sponsor, undefined);
  assert.equal(await engine.click(click(p, "account:1:accept", "guest")), true);
  assert.equal(db.get("session", "team").sponsor, "guest");
  await send("评估");
  await send("/usage", opt);
  const q = db.list("panel")[0];
  assert.equal(q.kind, "usage");
  assert.equal(q.account.usage.total, 0);
  assert.equal(q.account.sponsoredTokens, 16);
  assert.equal(await engine.click(click(q, "account:0:today", "owner")), false);
  assert.equal(await engine.click(click(q, "account:0:today", "guest")), true);
  assert.equal(db.get("panel", q.id).account.range, "today");
  assert.equal(
    await engine.click(click(p, "account:2:release", "guest")),
    true,
  );
  assert.equal(db.get("session", "team").sponsor, null);
});
test("unbinding a key stops even an already open sponsorship confirmation", async (t) => {
  const { send, db, engine } = await fixture(t, async () => response(), {
    personal: new Map([["guest", "not-real"]]),
  });
  await send("/agentplan", { user: "guest" });
  const p = db.list("panel")[0];
  assert.equal(
    await engine.click(click(p, "account:0:sponsor", "guest")),
    true,
  );
  await send("/agentplan logout", { user: "guest" });
  assert.equal(
    await engine.click(click(p, "account:1:accept", "guest")),
    false,
  );
});
