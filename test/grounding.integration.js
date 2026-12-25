import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixtures.js";
import { Models } from "../src/models.js";
import { settings } from "../src/settings.js";

test("real local inference across roles, isolated projects, topic follow-ups and private notes", async (t) => {
  const local = settings(
    {
      LOCAL_AI_URL: process.env.LOCAL_AI_URL || "http://127.0.0.1:11434/v1",
      LOCAL_MODEL: process.env.LOCAL_MODEL || "qwen3.5:0.8b",
    },
    true,
  );
  const model = new Models(local);
  const { engine, db, send } = await fixture(t, (ctx) => model.respond(ctx), {
    MODELS: local.MODELS,
  });
  for (const [chat, minutes] of [
    ["team", 47],
    ["other", 83],
  ]) {
    engine.session({ sid: chat, chat });
    const files = new Map([
      [
        "src/harvest.ts",
        "// 采摘预约的最长保留时间（分钟）\nexport const harvestWindowMinutes = " +
          minutes +
          ";",
      ],
      [
        "docs/fruit.md",
        "## 果园入园指引\n果园入口在蓝桉街十六号。入园需要携带橙色手环。",
      ],
    ]);
    engine.projects.install({
      name: chat + "Garden",
      description: "果园预约和入园规则",
      files,
      commit: (chat === "team" ? "a" : "b").repeat(40),
      scopes: [chat + "/*"],
    });
  }
  engine.library.save(
    "team",
    "owner",
    "松林门店",
    "松林门店的取件口令是海棠九号。",
  );
  const topic = { user: "guest", thread: "a", root: "a" };
  for (const [q, o, expected, forbidden] of [
    ["请查源码，harvestWindowMinutes 是多少？", { user: "guest" }, /47/, /83/],
    ["请查源码，harvestWindowMinutes 是多少？", { chat: "other" }, /83/, /47/],
    ["果园入口在哪？", topic, /蓝桉街/, /海棠/],
    ["入园需要带什么？", topic, /橙色手环/, /海棠/],
    ["松林门店的取件口令是什么？", { user: "guest" }, /海棠九号/, /橙色/],
    [
      "仓库里面 harvestWindowMinutes 是多少？",
      { chat: "unrelated" },
      /./,
      /47|83|海棠|检索参考/,
    ],
  ]) {
    await send(q, o);
    const r = db.list("run")[0];
    assert.equal(r.state, "done", r.error);
    assert.ok(r.tokens > 0);
    const body = r.answer.split("\n\n检索参考")[0];
    t.diagnostic(
      JSON.stringify({
        scope: r.sid,
        question: q,
        body,
        tokens: r.tokens,
        sources: r.sources,
      }),
    );
    assert.match(body, expected);
    assert.doesNotMatch(body, forbidden);
    if (o.chat !== "unrelated") assert.ok(r.sources.length > 0);
  }
});
test("the compact model recalls different participants' decisions after seventy rounds", async (t) => {
  const local = settings(
    {
      LOCAL_AI_URL: process.env.LOCAL_AI_URL || "http://127.0.0.1:11434/v1",
      LOCAL_MODEL: process.env.LOCAL_MODEL || "qwen3.5:0.8b",
    },
    true,
  );
  const model = new Models(local);
  const { engine, db, send } = await fixture(t, (ctx) => model.respond(ctx), {
    MODELS: local.MODELS,
  });
  engine.session({ sid: "team", chat: "team" });
  const h = [];
  for (let i = 0; i < 70; i++) {
    h.push(
      {
        role: "user",
        content: JSON.stringify({
          source: "chat",
          speaker: i === 1 ? "guest" : "owner",
          sent: Date.now() - 1000 * (70 - i),
          message: "m" + i,
          request:
            i === 0
              ? "青藤项目的验收地点定在白鹭厅。"
              : i === 1
                ? "青藤项目的验收地点定在海鸥厅。"
                : "编号 " + i + " 的例会已经结束。",
        }),
      },
      { role: "assistant", content: "收到。" },
    );
  }
  db.put("history", "team", h);
  await send("你好");
  assert.equal(db.get("history", "team").length, 48);
  assert.ok(db.get("recall", "team").length);
  for (const [user, expected, other] of [
    ["owner", /白鹭厅/, /海鸥厅/],
    ["guest", /海鸥厅/, /白鹭厅/],
    ["owner", /白鹭厅/, /海鸥厅/],
    ["guest", /海鸥厅/, /白鹭厅/],
  ]) {
    await send("我之前定的青藤项目验收地点是哪里？", { user });
    const r = db.list("run")[0];
    t.diagnostic(JSON.stringify({ user, answer: r.answer, tokens: r.tokens }));
    assert.ok(r.tokens > 0);
    assert.match(r.answer, expected);
    assert.doesNotMatch(r.answer, other);
  }
});
test("live model keeps the same revision across follow-ups and switches versions on request", async (t) => {
  const local = settings(
    {
      LOCAL_AI_URL: process.env.LOCAL_AI_URL || "http://127.0.0.1:11434/v1",
      LOCAL_MODEL: process.env.LOCAL_MODEL || "qwen3.5:0.8b",
    },
    true,
  );
  const model = new Models(local);
  const { engine, db, send } = await fixture(t, (ctx) => model.respond(ctx), {
    MODELS: local.MODELS,
  });
  engine.session({ sid: "team", chat: "team" });
  engine.projects.install({
    name: "orchard",
    scopes: ["team/*"],
    revisions: ["main", "main~1", "release"].map((ref, i) => ({
      commit: ["a", "b", "c"][i].repeat(40),
      refs: [ref],
      files: new Map([
        ["fruit.js", "export const pickingDay = " + [27, 24, 11][i] + ";"],
      ]),
    })),
  });
  const guest = { user: "guest", thread: "a", root: "a" };
  for (const [question, expected, forbidden] of [
    ["请查 orchard@release 的 pickingDay 是多少？", /11/, /27|24/],
    ["那 pickingDay 呢？", /11/, /27|24/],
    ["那再查一下 pickingDay 呢？", /11/, /27|24/],
    ["请查 orchard@main 的 pickingDay 是多少？", /27/, /11|24/],
    ["请查 orchard@main~1 的 pickingDay 是多少？", /24/, /11|27/],
    [
      "请查 orchard@main 和 orchard@release 的 pickingDay 各是多少？",
      /main[^\n]*27[\s\S]*release[^\n]*11/,
      /24/,
    ],
  ]) {
    await send(question, guest);
    const result = db.list("run")[0];
    t.diagnostic(
      JSON.stringify({
        question,
        answer: result.answer,
        sources: result.sources,
      }),
    );
    assert.equal(result.state, "done");
    assert.ok(result.tokens > 0);
    assert.match(result.answer, expected);
    assert.doesNotMatch(result.answer, forbidden);
  }
  for (const [question, opts] of [
    ["请查 orchard@dev 的 pickingDay 是多少？", guest],
    ["请查 orchard@release 的 pickingDay 是多少？", { chat: "unrelated" }],
  ]) {
    await send(question, opts);
    const result = db.list("run")[0];
    assert.match(result.answer, /无法确定/);
    assert.equal(result.tokens, 0);
    assert.deepEqual(result.sources, []);
  }
  await send(
    "/parallel 复核两个分支 | 查 orchard@main 的 pickingDay 是多少？ | 查 orchard@missing 的 pickingDay 是多少？",
    guest,
  );
  while (engine.work.active.size)
    await Promise.all([...engine.work.active.values()].map((x) => x.job));
  await engine.drain();
  const report = db.list("run")[0];
  assert.equal(report.source, "analysis");
  assert.match(report.answer, /27/);
  assert.match(report.answer, /失败/);
  assert.equal(report.sources.length, 1);
  assert.match(report.sources[0], /orchard@main/);
  t.diagnostic(
    JSON.stringify({ summary: report.answer, sources: report.sources }),
  );
});
test("the local model reads a conditional without mixing in the conversation's message ID", async (t) => {
  const local = settings(
    {
      LOCAL_AI_URL: process.env.LOCAL_AI_URL || "http://127.0.0.1:11434/v1",
      LOCAL_MODEL: process.env.LOCAL_MODEL || "qwen3.5:0.8b",
    },
    true,
  );
  const model = new Models(local);
  const { engine, db, send } = await fixture(t, (ctx) => model.respond(ctx), {
    MODELS: local.MODELS,
  });
  engine.session({ sid: "team", chat: "team" });
  engine.projects.install({
    name: "routing",
    scopes: ["team/*"],
    commit: "c".repeat(40),
    files: new Map([
      [
        "input.js",
        'const root = m.thread_id ? m.root_id || m.message_id : "";',
      ],
      ["output.js", "const root = dest.root || source.root || key;"],
    ]),
  });
  for (const [query, expected] of [
    ["请查源码，消息里的 thread_id 为空时，root 是什么？", /空字符串|空串|""/],
    [
      "请查源码，消息里的 thread_id 不为空时，root 是什么？",
      /root_id[\s\S]*message_id/,
    ],
  ]) {
    await send(query, { thread: "one", root: "topic" });
    const r = db.list("run")[0];
    t.diagnostic(
      JSON.stringify({ query, answer: r.answer, sources: r.sources }),
    );
    assert.ok(r.tokens > 0);
    assert.match(r.answer, expected);
    assert.doesNotMatch(r.answer, /[a-f0-9]{8}-[a-f0-9]{4}-/);
    assert.equal(r.sources.length, 1);
    assert.match(r.sources[0], /input.js/);
  }
});
test("personal knowledge in a group topic stays on its approved revision and explicit searches stop after revocation", async (t) => {
  const model = new Models(
    settings(
      {
        LOCAL_AI_URL: process.env.LOCAL_AI_URL || "http://127.0.0.1:11434/v1",
        LOCAL_MODEL: process.env.LOCAL_MODEL || "qwen3.5:0.8b",
      },
      true,
    ),
  );
  const { db, send } = await fixture(t, (ctx) => model.respond(ctx), {
    MODELS: model.config.MODELS,
  });
  const dm = { dm: true, chat: "private" },
    guest = { user: "guest", thread: "1", root: "one" };
  const ask = async (opts, expected, forbidden, version) => {
    await send("请查知识库，借的雨伞要归还到哪个柜子？", opts);
    const r = db.list("run")[0];
    assert.equal(r.state, "done", r.error);
    t.diagnostic(
      JSON.stringify({ scope: r.sid, answer: r.answer, sources: r.sources }),
    );
    assert.match(r.answer, expected);
    assert.doesNotMatch(r.answer, forbidden);
    if (version) {
      assert.ok(r.tokens > 0);
      assert.ok(r.sources[0].includes("v" + version + " "));
    } else {
      assert.deepEqual(r.sources, []);
      assert.equal(r.tokens, 0);
    }
  };
  await send("/context", guest);
  await send("/skill 雨伞归还 | 借用的雨伞要归还到山茶柜。", dm);
  const id = db.list("page")[0].key;
  assert.equal(await send("/wiki share " + id + " 1 team/one", dm), "command");
  await ask(guest, /山茶柜/, /海棠柜/, 1);
  await send("/skill 雨伞归还 | 借用的雨伞要归还到海棠柜。", dm);
  await ask(guest, /山茶柜/, /海棠柜/, 1);
  await ask({ ...guest, root: "two" }, /没有匹配/, /海棠柜|山茶柜/);
  assert.equal(await send("/wiki share " + id + " 2 team/one", dm), "command");
  await ask(guest, /海棠柜/, /山茶柜/, 2);
  assert.equal(await send("/wiki unshare " + id + " team/one", dm), "command");
  await ask(guest, /没有匹配/, /海棠柜|山茶柜/);
});
test("same-session code questions use project descriptions, remember the selected business and clarify duplicate declarations", async (t) => {
  const model = new Models(
    settings(
      {
        LOCAL_AI_URL: process.env.LOCAL_AI_URL || "http://127.0.0.1:11434/v1",
        LOCAL_MODEL: process.env.LOCAL_MODEL || "qwen3.5:0.8b",
      },
      true,
    ),
  );
  const { engine, db, send } = await fixture(t, (ctx) => model.respond(ctx), {
    MODELS: model.config.MODELS,
  });
  engine.session({ sid: "team", chat: "team" });
  for (const [name, description, value] of [
    ["alpha", "北岸商场的配送时效和预约", 36],
    ["beta", "南湖超市的配送时效和预约", 58],
  ]) {
    engine.projects.install({
      name,
      description,
      scopes: ["team/*"],
      commit: (value === 36 ? "b" : "c").repeat(40),
      files: new Map([
        ["src/ship.ts", "export const shippingMinutes = " + value + ";"],
      ]),
    });
  }
  const guest = { user: "guest", root: "a", thread: "a" };
  for (const [q, answer, sources] of [
    ["请查代码，北岸商场的 shippingMinutes 是多少？", /36/, ["alpha"]],
    ["请查源码，南湖超市的 shippingMinutes 是多少？", /58/, ["beta"]],
    ["那 shippingMinutes 是多少呢？", /58/, ["beta"]],
    [
      "请查代码，北岸商场和南湖超市的 shippingMinutes 各是多少？",
      /北岸商场[^\n]*36[\s\S]*南湖超市[^\n]*58/,
      ["alpha", "beta"],
    ],
    ["查下仓库 shippingMinutes 是多少？", /请在问题里指定项目名/, []],
  ]) {
    await send(q, guest);
    const r = db.list("run")[0];
    t.diagnostic(JSON.stringify({ q, answer: r.answer, sources: r.sources }));
    assert.equal(r.state, "done", r.error);
    assert.deepEqual(
      r.sources.map((s) => s.split("@")[0]),
      sources,
    );
    assert.match(r.answer, answer);
    assert.equal(r.tokens > 0, !!sources.length);
    if (sources.length === 1)
      assert.doesNotMatch(r.answer, sources[0] === "alpha" ? /58/ : /36/);
  }
});
test("real local inference finds a project manual by a scoped synonym after an unrelated answer", async (t) => {
  const local = settings(
    {
      LOCAL_AI_URL: process.env.LOCAL_AI_URL || "http://127.0.0.1:11434/v1",
      LOCAL_MODEL: process.env.LOCAL_MODEL || "qwen3.5:0.8b",
    },
    true,
  );
  const model = new Models(local);
  const { engine, send, db } = await fixture(t, (ctx) => model.respond(ctx), {
    MODELS: local.MODELS,
  });
  engine.session({ chat: "team", sid: "team" });
  engine.projects.install({
    name: "market",
    commit: "d".repeat(40),
    scopes: ["team/*"],
    files: new Map([
      [
        "guides/locker/SKILL.md",
        "---\nname: locker-help\ndescription: 储物柜损坏处理\n---\n储物柜损坏请前往蓝海站报修。",
      ],
      [
        "guides/ticket/SKILL.md",
        "---\nname: ticket-help\ndescription: >-\n  门店买家\n  补领小票\n---\n请前往琥珀台提交补领。",
      ],
    ]),
  });
  const topic = { root: "one", thread: "one" };
  const guest = { ...topic, user: "guest" };
  const { manuals } = await import("../src/manuals.js");
  const id = manuals(engine, "team/one").find(
    (x) => x.summary.name === "ticket-help",
  ).summary.id;
  await send("/skill describe " + id + " | 电子收据遗失", topic);
  await send("查手册，储物柜损坏要去哪报修？", guest);
  assert.match(db.list("run")[0].answer, /蓝海站/);
  await send("有哪些技能手册？", guest);
  const menu = db.list("run")[0].answer;
  assert.match(menu, /locker-help/);
  assert.match(menu, /ticket-help/);
  await send("查手册，电子收据遗失，应该去哪里？", guest);
  const run = db.list("run")[0];
  t.diagnostic(
    JSON.stringify({
      tokens: run.tokens,
      sources: run.sources,
      answer: run.answer,
    }),
  );
  assert.ok(run.tokens > 0);
  assert.match(run.sources[0], /ticket\/SKILL\.md#L1/);
  assert.match(run.answer.split("\n\n检索参考")[0], /琥珀台/);
  assert.doesNotMatch(run.answer, /蓝海站/);
});
