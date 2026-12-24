import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fixture, click, message, response } from "./fixtures.js";
import { inbound } from "../src/message.js";
import { settings } from "../src/settings.js";
import { Engine } from "../src/engine.js";
import { openStore } from "../src/store.js";
import { Playground } from "../src/playground.js";
import { ConnectionCheck } from "../src/connection-check.js";
import { permissions, enroll } from "../src/enroll.js";

test("personal enrollment asks for bot membership events and refuses an unusable application ID before saving", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bot-create-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "test.env");
  assert.ok(permissions.scopes.tenant.includes("im:chat.members:bot_access"));
  assert.ok(!permissions.scopes.tenant.includes("im:message.group_msg"));
  assert.equal(permissions.scopes.user, undefined);
  await assert.rejects(
    enroll({ file, env: {} }, async () => ({
      client_id: "cli_invalid",
      client_secret: "invalid",
    })),
    /应用信息/,
  );
  await assert.rejects(readFile(file), { code: "ENOENT" });
});

test("rich-text mention placeholders, names with dollar signs and bare mentions", () => {
  const data = message(
    {
      content: [
        [
          { tag: "at", user_id: "@_user_1", user_name: "机器人" },
          { tag: "text", text: " /验收" },
        ],
      ],
    },
    { type: "post" },
  );
  data.message.mentions[0].key = "@_user_1";
  assert.equal(inbound(data, "assistant").text, "/验收");
  data.message.content = JSON.stringify({
    post: {
      zh_cn: JSON.parse(data.message.content),
      en_us: {
        content: [[{ tag: "text", text: "ignore translated duplicate" }]],
      },
    },
  });
  assert.equal(inbound(data, "assistant").text, "/验收");
  data.message.content = JSON.stringify({
    content: [[{ tag: "at", user_id: "@_user_1" }]],
  });
  assert.equal(inbound(data, "assistant").text, "");
  data.message.message_type = "text";
  data.message.content = JSON.stringify({ text: "@_user_1 @_user_10" });
  data.message.mentions.push({
    key: "@_user_10",
    name: "Alice $&",
    id: { open_id: "someone" },
  });
  assert.equal(inbound(data, "assistant").text, "@Alice $&");
});

test("private, group and topic receipts cannot be assembled from unrelated activity", async (t) => {
  const { engine, send, db } = await fixture(t);
  const progress = () => engine.checks.snapshot().trials;
  const topic = { thread: "th", root: "topic" };
  const privateChat = { chat: "dm", mention: false, dm: true };
  const ask = async (opts) => {
    await send("/验收", opts);
    return db.list("probe")[0];
  };
  const group = await ask({});
  const dm = await ask(privateChat);
  const sub = await ask(topic);
  const press = (p) => engine.click(click(p, "connect-test"));
  assert.deepEqual(progress(), {
    private: "sent",
    group: "sent",
    topic: "sent",
  });
  await send("answer before clicking");
  await press(dm);
  await send("reply to the private request", privateChat);
  assert.deepEqual(progress(), {
    private: "answered",
    group: "sent",
    topic: "sent",
  });
  await press(group);
  await press(sub);
  await send("other chat", { chat: "elsewhere" });
  await send("another speaker", { user: "another" });
  await send("other topic", { ...topic, root: "other" });
  await send("/help");
  assert.deepEqual(progress(), {
    private: "answered",
    group: "clicked",
    topic: "clicked",
  });
  await send("test on topic", topic);
  assert.equal(progress().topic, "answered");
  assert.equal(progress().group, "clicked");
  await send("new group question");
  assert.equal(progress().group, "answered");
  assert.deepEqual(new ConnectionCheck(engine).progress(), {});
  assert.ok(!JSON.stringify(progress()).includes("owner"));
});
test("a fallback, delivery error, expired button or a stale card cannot complete a trial", async (t) => {
  const { engine, send, db, port } = await fixture(t, async () => ({
    ...response(),
    usage: { input: 0, output: 0 },
  }));
  await send("/验收");
  const [old] = db.list("probe");
  await send("/验收");
  const [current] = db.list("probe");
  const press = (p) => engine.click(click(p, "connect-test"));
  await press(old);
  assert.equal(engine.checks.progress().group, "sent");
  const patch = port.patch;
  port.patch = async () => {
    throw Error("update rejected");
  };
  await assert.rejects(press(current), /rejected/);
  assert.equal(engine.checks.progress().group, "sent");
  port.patch = patch;
  await press(current);
  await send("missing usage");
  assert.equal(engine.checks.progress().group, "clicked");
  await send("/验收");
  const [last] = db.list("probe");
  db.put("probe", last.id, { ...last, expires: Date.now() - 100 });
  assert.equal(await press(last), false);
  assert.equal(engine.checks.progress().group, "sent");
});
test("application changes isolate chat data, jobs, files, control keys, backups and owners", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bot-accounts-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = (letter, user) => ({
    DATA_DIR: dir,
    FEISHU_APP_ID: "cli_" + letter.repeat(16),
    ADMIN_IDS: user,
    ALLOWED_USERS: user,
    AI_KEY: "local",
  });
  async function visit(letter, user, fn) {
    const config = settings(env(letter, user));
    const db = openStore(config.root);
    const engine = new Engine(config, db, new Playground(db), {
      respond: async () => response(),
    });
    try {
      await fn(engine, db, config.root);
    } finally {
      await engine.stop();
      db.close();
    }
  }
  await visit("a", "first", async (e, db, dirA) => {
    db.put("history", "team", ["first user's chat"]);
    e.jobs.create(
      { chat: "team", sid: "team", speaker: "first" },
      "clock",
      "a reminder",
      { delay: "1h" },
    );
    await e.tools.write("team", "private.txt", "first");
    await writeFile(join(dirA, "control.key"), "test");
    const result = execFileSync(
      process.execPath,
      [resolve("scripts/backup.js")],
      { cwd: dir, env: env("a", "first"), encoding: "utf8" },
    );
    const backup = result.trim().split("备份完成 ")[1];
    assert.equal(
      JSON.parse(await readFile(join(backup, "manifest.json"))).status,
      "ok",
    );
    const copy = openStore(backup);
    try {
      assert.deepEqual(copy.get("history", "team"), ["first user's chat"]);
    } finally {
      copy.close();
    }
  });
  await visit("b", "second", async (e, db, dirB) => {
    assert.ok(!e.admin("first"));
    assert.equal(db.get("history", "team"), null);
    assert.equal(e.jobs.active().length, 0);
    assert.deepEqual(await e.tools.list("team"), []);
    await assert.rejects(readFile(join(dirB, "control.key")), {
      code: "ENOENT",
    });
    e.receive("message", {
      ...message("/验收", { user: "second" }),
      app_id: env("a", "first").FEISHU_APP_ID,
    });
    assert.equal(e.handlers.size, 0);
  });
  await visit("a", "first", async (e, db) => {
    assert.deepEqual(db.get("history", "team"), ["first user's chat"]);
    assert.equal(e.jobs.active().length, 1);
    assert.deepEqual(await e.tools.list("team"), ["private.txt"]);
  });
  await visit("a", "replacement", async (e) => {
    assert.equal(e.admin("first"), false);
    assert.equal(e.allowed("first", "team"), false);
    assert.equal(e.admin("replacement"), true);
  });
});
