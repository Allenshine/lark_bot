import { postSummary } from "./typography.js";
import { uid, clip } from "./store.js";
export class Playground {
  bot = "assistant";
  constructor(db) {
    this.db = db;
  }
  async includesMember(chat, user) {
    return (await this.members(chat)).people.includes(user);
  }
  async members(chat) {
    return {
      count: chat === "solo" ? 1 : 3,
      verified: true,
      topic: chat === "topic",
      people: ["owner", "guest"],
    };
  }
  async send(target, type, body) {
    const mid = "om_" + uid();
    this.db.put("demo", mid, {
      mid,
      sid: target.sid,
      chat: target.chat,
      root: target.root,
      type,
      body,
      at: Date.now(),
      speaker: "assistant",
    });
    return mid;
  }
  editPost(key, body) {
    return this.patch(key, body);
  }
  async patch(key, body) {
    const value = this.db.get("demo", key);
    if (!value) throw Error("找不到这张卡片");
    this.db.put("demo", key, { ...value, body });
  }
  async recall(key) {
    this.db.delete("demo", key);
  }
  async react(key, emoji) {
    const value = this.db.get("demo", key);
    if (value) this.db.put("demo", key, { ...value, emoji });
    return emoji;
  }
  async unreact(key) {
    return this.react(key, "");
  }
  async quote(key) {
    const row = this.db.get("demo", key);
    return row
      ? [
          {
            sender: row.speaker,
            text: clip(postSummary(row.body) || row.body?.text),
            files: [],
          },
        ]
      : [];
  }
  async recent(chat) {
    return this.db
      .list("incoming")
      .filter((x) => x.chat === chat)
      .slice(0, 20)
      .reverse();
  }
  async upload(name, bytes, image) {
    const key = uid();
    this.db.put("sampleFile", key, { name, size: bytes.length });
    return image ? { image_key: key } : { file_key: key };
  }
  async share(chat, period) {
    return (
      "https://example.invalid/join/" + encodeURIComponent(chat) + "/" + period
    );
  }
  async chat(name) {
    return { chat_id: "local_" + uid().slice(0, 8), name };
  }
  async blocks(key) {
    const text = await this.document(key);
    return {
      revision: this.db.get("sampleRevision", key, 1),
      blocks: text.split("\n").map((t, i) => ({
        id: String(i),
        text: t,
        elements: [{ text_run: { content: t } }],
      })),
    };
  }
  async patchBlocks(key, revision, updates) {
    const current = await this.blocks(key);
    if (current.revision !== revision) throw Error("文档版本冲突");
    const lines = current.blocks.map((b) => b.text);
    for (const u of updates)
      lines[Number(u.block_id)] = u.update_text_elements.elements
        .map((e) => e.text_run.content)
        .join("");
    this.db.put("sampleDoc", key, lines.join("\n"));
    this.db.put("sampleRevision", key, revision + 1);
  }
  async document(key) {
    return this.db.get("sampleDoc", key, "本地示例文档");
  }
  async publish(title, text) {
    const key = uid();
    this.db.put("sampleDoc", key, text);
    return "demo-doc/" + key;
  }
  close() {}
}
