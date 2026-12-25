import { clip } from "./store.js";

// Only the root text can be reused. Quoted parents and attachments always use the live reader.
export class TopicText {
  constructor(clock = Date.now) {
    this.clock = clock;
    this.items = new Map();
  }
  forget(sid) {
    this.items.delete(sid);
  }
  leave(chat) {
    for (const [sid, item] of this.items)
      if (item.chat === chat) this.forget(sid);
  }
  remember(input, row) {
    this.forget(input.sid);
    if (
      !row?.text ||
      (row.kind && !["text", "post"].includes(row.kind)) ||
      row.files?.length ||
      row.mid !== input.root
    )
      return;
    if (this.items.size >= 256) this.forget(this.items.keys().next().value);
    this.items.set(input.sid, {
      at: this.clock(),
      chat: input.chat,
      row: { ...row, text: clip(row.text, 2500), files: [] },
    });
  }
  seed(input) {
    if (
      !input.fresh &&
      input.source === "chat" &&
      input.root &&
      input.root === input.mid &&
      input.kind === "text" &&
      !input.files?.length &&
      !input.followup
    )
      this.remember(input, {
        mid: input.mid,
        text: input.text,
        time: input.time,
        sender: input.speaker,
        history: true,
      });
  }
  async read(input, key, readLive) {
    const rows = async () => {
      const data = await readLive();
      return (data || []).filter((row) => !row.chat || row.chat === input.chat);
    };
    if (
      input.fresh ||
      input.source !== "chat" ||
      !input.root ||
      key !== input.root
    )
      return rows();
    const saved = this.items.get(input.sid);
    const age =
      saved?.chat === input.chat && saved.row.mid === key
        ? this.clock() - saved.at
        : Infinity;
    if (age < 600_000 && input.parent !== key)
      return [{ ...saved.row, cached: true }];
    try {
      const result = await rows();
      this.remember(input, result.length === 1 ? result[0] : null);
      return result;
    } catch (error) {
      if (age < 1_800_000 && (error.transient || error.name === "TimeoutError"))
        return [{ ...saved.row, cached: true, stale: true }];
      this.forget(input.sid);
      throw error;
    }
  }
}
