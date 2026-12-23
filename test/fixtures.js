import { settings } from "../src/settings.js";
import { openStore, uid } from "../src/store.js";
import { Engine } from "../src/engine.js";
import { Playground } from "../src/playground.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function message(text, opts = {}) {
  const {
    chat = "team",
    user = "owner",
    mid = uid(),
    parent = "",
    root = "",
    thread = "",
    type = "text",
    mention = true,
    people = [],
    dm = false,
  } = opts;
  return {
    sender: { sender_type: "user", sender_id: { open_id: user } },
    message: {
      message_id: mid,
      chat_id: chat,
      chat_type: dm ? "p2p" : "group",
      message_type: type,
      content: JSON.stringify(typeof text === "string" ? { text } : text),
      root_id: root,
      parent_id: parent,
      thread_id: thread,
      create_time: String(Date.now()),
      mentions: [
        ...(mention ? [{ key: "@_bot", id: { open_id: "assistant" } }] : []),
        ...people.map((p) => ({ key: "@" + p, id: { open_id: p }, name: p })),
      ],
    },
  };
}
export function click(row, key, who = "owner", extra = {}) {
  return {
    operator: { open_id: who },
    action: { value: { ref: row.id, key } },
    context: { open_message_id: row.mid, open_chat_id: row.chat, ...extra },
  };
}
export const response = (text = "完成") => ({
  text,
  calls: [],
  usage: { input: 13, output: 3, cached: 4 },
});
export const call = (name, args) => ({
  text: "",
  calls: [{ id: uid(), name, args }],
  usage: { input: 8, output: 1 },
});
export async function fixture(t, respond = async () => response(), patch = {}) {
  const root = await mkdtemp(join(tmpdir(), "foreman-test-"));
  const config = { ...settings({ PORT: "0" }, true), ...patch, root };
  const db = openStore(root);
  const port = new Playground(db);
  const engine = new Engine(config, db, port, { respond });
  const send = async (...args) => {
    const result = await engine.message(message(...args));
    await engine.drain();
    return result;
  };
  const dest = {
    chat: "team",
    root: "",
    sid: "team",
    speaker: "owner",
    dm: false,
  };
  t.after(async () => {
    await engine.stop();
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  return { config, db, port, engine, send, dest };
}
