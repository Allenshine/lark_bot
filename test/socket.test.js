import test from "node:test";
import assert from "node:assert/strict";
import { WebSocketServer } from "ws";
import { once } from "node:events";
import protobuf from "protobufjs";
import { Feishu } from "../src/feishu.js";
import { fixture, message, click } from "./fixtures.js";
import { uid } from "../src/store.js";

// A loopback peer drives the real SDK socket, including its binary envelope and response.
const wire = protobuf
  .parse(
    `syntax="proto3";
message Pair {string key=1; string value=2;}
message Packet {uint64 serial=1; uint64 log=2; int32 service=3; int32 method=4; repeated Pair headers=5; bytes payload=8;}
`,
  )
  .root.lookupType("Packet");

async function peer(t) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const waiting = once(server, "connection");
  const httpInstance = {
    request: async ({ url }) => {
      assert.ok(url.endsWith("/callback/ws/endpoint"));
      return {
        code: 0,
        data: {
          URL:
            "ws://127.0.0.1:" +
            server.address().port +
            "/socket?device_id=a&service_id=123",
          ClientConfig: {
            PingInterval: 30,
            ReconnectCount: 1,
            ReconnectInterval: 1,
            ReconnectNonce: 0,
          },
        },
      };
    },
  };
  t.after(() => {
    for (const sock of server.clients) sock.terminate();
    server.close();
  });
  return { waiting, httpInstance };
}

async function transmit(ws, kind, event, id = uid()) {
  const ack = Promise.withResolvers();
  const handle = (buf) => {
    const frame = wire.decode(buf);
    if (
      frame.method !== 1 ||
      !frame.headers.some((h) => h.key === "message_id" && h.value === id)
    )
      return;
    ws.off("message", handle);
    ack.resolve(JSON.parse(frame.payload.toString()));
  };
  ws.on("message", handle);
  const data = Buffer.from(
    JSON.stringify({
      schema: "2.0",
      header: { event_id: id, event_type: kind },
      event,
    }),
  );
  const half = Math.floor(data.length / 2);
  for (const [i, payload] of [
    data.subarray(0, half),
    data.subarray(half),
  ].entries()) {
    const headers = Object.entries({
      message_id: id,
      sum: "2",
      seq: String(i),
      type: "event",
      trace_id: "trace",
    }).map(([key, value]) => ({ key, value }));
    ws.send(
      wire
        .encode({
          serial: i + 1,
          log: 17,
          method: 1,
          service: 123,
          headers,
          payload,
        })
        .finish(),
    );
  }
  const value = await ack.promise;
  assert.equal(value.code, 200);
  return value.data
    ? JSON.parse(Buffer.from(value.data, "base64").toString())
    : null;
}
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
        (x) => x.path.endsWith("/root/reply") && x.body.reply_in_thread,
      ),
    );
    assert.equal(db.list("run")[0].state, "done");
  },
);
