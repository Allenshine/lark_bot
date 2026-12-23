import assert from "node:assert/strict";
import { uid } from "../src/store.js";
import { WebSocketServer } from "ws";
import { once } from "node:events";
import protobuf from "protobufjs";
// A loopback peer drives the real SDK socket, including its binary envelope and response.
function packet() {
  return protobuf
    .parse(
      `syntax="proto3";
message Pair {string key=1; string value=2;}
message Packet {uint64 serial=1; uint64 log=2; int32 service=3; int32 method=4; repeated Pair headers=5; bytes payload=8;}
`,
    )
    .root.lookupType("Packet");
}

export async function peer(t) {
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

export async function transmit(ws, kind, event, id = uid()) {
  const wire = packet();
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
