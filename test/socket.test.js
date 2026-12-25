import test from "node:test";
import assert from "node:assert/strict";
import { peer, transmit } from "./loopback.js";
import { Feishu } from "../src/feishu.js";
import { fixture, message, click } from "./fixtures.js";
import { uid } from "../src/store.js";

test(
  "official WebSocket client handles binary fragments, redelivery, a real button payload and a thread answer",
  { timeout: 8000 },
  async (t) => {
    const { engine, db, config } = await fixture(t);
    const { waiting, httpInstance } = await peer(t);
    const calls = [];
    const port = new Feishu(
      {
        ...config,
        FEISHU_APP_ID: "cli_" + "0".repeat(16),
        FEISHU_APP_SECRET: "A".repeat(32),
      },
      async (url, req) => {
        const path = new URL(url).pathname;
        calls.push({
          path,
          method: req.method,
          body: req.body ? JSON.parse(req.body) : null,
        });
        const ok = (data) => Response.json({ code: 0, data });
        if (path.includes("/auth/"))
          return Response.json({
            code: 0,
            tenant_access_token: "local",
            expire: 3600,
          });
        if (path.endsWith("/info"))
          return Response.json({ code: 0, bot: { open_id: "assistant" } });
        if (path.endsWith("/members"))
          return ok({
            items: [{ member_id: "owner" }, { member_id: "guest" }],
          });
        if (path.endsWith("/reply")) return ok({ message_id: "m_" + uid() });
        if (path.endsWith("/reactions")) return ok({ reaction_id: "reaction" });
        return ok({});
      },
    );
    engine.port = port;
    engine.delivery.port = port;
    t.after(() => port.close());
    await port.connect((kind, e) => engine.receive(kind, e), httpInstance);
    const [ws] = await waiting;
    await port.ready;
    const drain = async () => {
      await Promise.all([...engine.handlers.values()]);
      await engine.drain();
    };
    const input = message("@_bot /ask 现在开始吗 | 开始 | 等等", {
      thread: "t",
      root: "root",
    });
    await transmit(ws, "im.message.receive_v1", input, "event-one");
    await drain();
    await transmit(ws, "im.message.receive_v1", input, "event-two");
    await drain();
    assert.equal(db.list("panel").length, 1);
    const panel = db.list("panel")[0];
    const ack = await transmit(
      ws,
      "card.action.trigger",
      click(panel, "vote:0"),
    );
    assert.equal(ack.toast.type, "info");
    await drain();
    assert.equal(db.get("panel", panel.id).state, "done");
    assert.ok(
      calls.find((r) => r.method === "PATCH" && r.path.endsWith(panel.mid)),
    );
    const responses = calls.filter((r) => r.body?.msg_type);
    assert.deepEqual(
      responses.map((x) => x.body.msg_type),
      ["interactive", "interactive", "post"],
    );
    assert.ok(
      responses.every(
        (x, i) =>
          x.path.endsWith(
            "/" + (i ? "root" : input.message.message_id) + "/reply",
          ) && x.body.reply_in_thread,
      ),
    );
    assert.equal(db.list("run")[0].state, "done");
  },
);
