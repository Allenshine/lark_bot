import { Feishu } from "../src/feishu.js";
import { peer, transmit } from "./loopback.js";
import { message, click } from "./fixtures.js";
import { uid } from "../src/store.js";
import { setTimeout as wait } from "node:timers/promises";
import { writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
// Loaded only by the temporary test entry point. No production messages leave the process.
assert.equal(process.env.STARTUP_TEST, "loopback");
const link = Feishu.prototype.connect,
  identify = Feishu.prototype.identify;
let probe,
  answered,
  patched = 0;
const posts = [];
Feishu.prototype.identify = function () {
  assert.equal(this.config.FEISHU_APP_ID, "cli_" + "0".repeat(16));
  assert.deepEqual(this.config.ALLOWED_USERS, ["ou_case"]);
  assert.equal(this.config.AI_BASE_URL, process.env.LOCAL_AI_URL);
  this.transport = async (url, opt) => {
    const path = new URL(url).pathname,
      data = JSON.parse(opt.body || "{}");
    const ok = (x) => Response.json({ code: 0, data: x });
    if (path.includes("/auth/"))
      return ok({ tenant_access_token: "test", expire: 3600 });
    if (path.endsWith("/bot/v3/info"))
      return ok({ bot: { open_id: "assistant" } });
    if (path.endsWith("/members"))
      return ok({
        items: [{ member_id: "ou_case" }, { member_id: "ou_other" }],
      });
    if (path.includes("/chats/"))
      return ok({ name: "local", chat_mode: "group" });
    if (path.endsWith("/reactions")) return ok({ reaction_id: uid() });
    if (opt.method === "PATCH") {
      patched++;
      return ok({});
    }
    if (opt.method === "DELETE") return ok({});
    if (opt.method === "GET") return ok({ items: [] });
    const mid = uid(),
      body = JSON.parse(data.content);
    posts.push(data.msg_type);
    const btn = body?.body?.elements?.find((x) => x.tag === "button");
    if (btn?.behaviors?.[0]?.value?.key === "connect-test")
      probe = { id: btn.behaviors[0].value.ref, chat: data.receive_id, mid };
    if (data.msg_type === "post")
      answered = JSON.stringify(body).includes("15");
    return ok({ message_id: mid, chat_id: data.receive_id });
  };
  return identify.call(this);
};
Feishu.prototype.connect = async function (accept) {
  const cleanups = [];
  const { waiting, httpInstance } = await peer({
    after: (f) => cleanups.push(f),
  });
  process.once("disconnect", () => cleanups.forEach((f) => f()));
  await link.call(this, accept, httpInstance);
  const [ws] = await waiting;
  await this.ready;
  const say = (u, txt) =>
    transmit(ws, "im.message.receive_v1", message("@_bot " + txt, { user: u }));
  await say("ou_other", "/验收");
  await wait(300);
  assert.equal(posts.length, 0);
  await say("ou_case", "/验收");
  for (let i = 0; i < 50 && !probe; i++) await wait(100);
  assert.ok(probe);
  const result = await transmit(
    ws,
    "card.action.trigger",
    click(probe, "connect-test", "ou_case"),
  );
  assert.ok(result.toast);
  for (let i = 0; i < 50 && patched === 0; i++) await wait(50);
  assert.ok(patched > 0);
  await say("ou_case", "只回复数字，7 加 8 是多少？");
  for (let i = 0; i < 550 && answered == null; i++) await wait(100);
  assert.equal(answered, true);
  assert.ok(patched > 0);
  await writeFile("result.json", JSON.stringify({ posts, patched, answered }));
};
