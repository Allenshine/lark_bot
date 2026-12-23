import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { Feishu } from "../src/feishu.js";
import { Models } from "../src/models.js";
import { fixture, message, call, response } from "./fixtures.js";

test("official dispatcher accepts event envelopes, returns card ACK and preserves the message context", async (t) => {
  const { engine, db } = await fixture(t);
  const dispatch = new Feishu({}).events((kind, event) =>
    engine.receive(kind, event),
  );
  const emit = async (type, id, event) => {
    const r = await dispatch.invoke(
      { schema: "2.0", header: { event_type: type, event_id: id }, event },
      { needCheck: false },
    );
    await Promise.all(engine.handlers.values());
    await engine.drain();
    return r;
  };
  const packet = message("/ask 选哪项 | A | B");
  await emit("im.message.receive_v1", "evt1", packet);
  await emit("im.message.receive_v1", "evt1", packet);
  assert.equal(db.list("panel").length, 1);
  const card = db.list("panel")[0];
  const data = db.get("demo", card.mid);
  const value = data.body.body.elements.find((c) => c.tag === "column_set")
    .columns[0].elements[0].behaviors[0].value;
  const reply = await emit("card.action.trigger", "evt2", {
    context: { open_chat_id: "team", open_message_id: card.mid },
    operator: { open_id: "owner" },
    action: { tag: "button", value },
  });
  assert.equal(reply.toast.type, "info");
  assert.equal(db.list("run")[0].source, "callback");
  assert.equal(db.get("panel", card.id).votes.owner, 0);
});
test("HTTP chat completion uses the selected payer and round-trips function calls", async (t) => {
  const requests = [];
  const api = createServer(async (req, res) => {
    let body = "";
    for await (const piece of req) body += piece;
    requests.push({
      path: req.url,
      auth: req.headers.authorization,
      json: JSON.parse(body),
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [
          {
            message:
              requests.length === 1
                ? {
                    tool_calls: [
                      {
                        id: "c1",
                        function: {
                          name: "search",
                          arguments: '{"query":"date"}',
                        },
                      },
                    ],
                  }
                : { content: "Friday" },
          },
        ],
        usage: { prompt_tokens: 8, completion_tokens: 2 },
      }),
    );
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  t.after(() => api.close());
  const models = new Models({
    AI_BASE_URL: "http://127.0.0.1:" + api.address().port + "/v1",
    personal: new Map([["owner", "fixture-value"]]),
  });
  const { send, db, engine } = await fixture(t, (ctx) => models.respond(ctx), {
    personal: models.config.personal,
  });
  engine.library.save("team", "owner", "date", "Friday");
  await send("/sponsor on");
  await send("what date?");
  assert.equal(requests.length, 2);
  assert.equal(requests[0].path, "/v1/chat/completions");
  assert.equal(requests[0].auth, "Bearer fixture-value");
  assert.ok(!requests[0].json.tools.some((x) => x.function.name === "shell"));
  assert.equal(requests[1].json.messages.at(-1).tool_call_id, "c1");
  assert.match(requests[1].json.messages.at(-1).content, /Friday/);
  assert.equal(db.list("run")[0].answer, "Friday");
  assert.equal(db.totals({ payer: "owner" })[0].input, 16);
});
test("messages arriving while the model issues a choice are requeued instead of dropped", async (t) => {
  const pending = Promise.withResolvers(),
    started = Promise.withResolvers();
  const { engine, db } = await fixture(t, async ({ run }) => {
    if (run.title === "first") {
      started.resolve();
      await pending.promise;
      return call("ask", { question: "Which?", options: ["A", "B"] });
    }
    return response(run.title);
  });
  await engine.message(message("first"));
  await started.promise;
  await engine.message(message("second"));
  pending.resolve();
  await engine.drain();
  assert.equal(db.list("run").length, 2);
  assert.equal(db.list("run")[0].answer, "second");
  assert.equal(db.list("run")[1].state, "waiting");
});
test("file attachment is persisted and a file tool cannot read outside the current session", async (t) => {
  const { engine, port, send, db } = await fixture(
    t,
    async ({ messages, files }) => {
      assert.match(messages.at(-1).content, /local note/);
      assert.equal(files.length, 1);
      return response(files[0].name);
    },
  );
  port.download = async () => Buffer.from("local note");
  await send({ file_name: "note.txt", file_key: "resource" }, { type: "file" });
  const answer = db.list("run")[0].answer;
  assert.match(answer, /note\.txt$/);
  assert.equal(
    (await engine.tools.read("team", answer)).toString(),
    "local note",
  );
});
test("stale callbacks fail after the next round, a proxy cannot sign for unspecified people", async (t) => {
  const { send, engine, db } = await fixture(t);
  await send("/ack @a @b | @proxy", { people: ["a", "b", "proxy"] });
  const panel = db.list("panel")[0];
  const proxy = (who, target) =>
    engine.click({
      operator: { open_id: who },
      context: { open_chat_id: panel.chat, open_message_id: panel.mid },
      action: { value: { ref: panel.id, key: "proxy:" + target } },
    });
  assert.equal(await proxy("outsider", "a"), false);
  assert.equal(await proxy("proxy", "outsider"), false);
  assert.equal(await proxy("proxy", "a"), true);
  assert.equal(await proxy("proxy", "a"), false);
  assert.equal(await proxy("proxy", "b"), true);
  await engine.drain();
  const r = db.list("run")[0];
  await send("next");
  assert.equal(
    await engine.click({
      operator: { open_id: "owner" },
      context: { open_chat_id: r.chat, open_message_id: r.mid },
      action: { value: { ref: r.id, key: "stop" } },
    }),
    false,
  );
});
