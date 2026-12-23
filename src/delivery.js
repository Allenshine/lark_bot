import { postSummary } from "./typography.js";
import { clean, uid, clip } from "./store.js";
import { posts, nonce } from "./message.js";
import { progress, ballot, modelPicker } from "./cards.js";

export class Delivery {
  constructor(db, port) {
    this.db = db;
    this.port = port;
    this.lanes = new Map();
  }
  async soft(sid, fn) {
    try {
      return await fn();
    } catch (e) {
      this.db.log(sid, "delivery.warning", { message: clean(e.message) });
    }
  }
  async send(target, type, body, key = uid(), back = null) {
    const existing = this.db.get("posted", key);
    if (existing) return existing.mid;
    const mid = await this.port.send(target, type, body, nonce(key, 0));
    this.db.put("posted", key, { mid });
    this.db.put("out", mid, {
      sid: target.sid,
      chat: target.chat,
      root: target.root,
      mid,
      back,
      text: clip(postSummary(body) || body.header?.title?.content || type, 320),
      at: Date.now(),
    });
    this.db.log(target.sid, "sent", { mid, type });
    return mid;
  }
  async text(target, text, key = uid(), back = null) {
    let i = 0;
    const ids = [];
    for (const body of posts(text)) {
      ids.push(await this.send(target, "post", body, key + ":" + i++, back));
    }
    return ids;
  }
  async panel(target, panel, models) {
    const render =
      panel.kind === "model" ? modelPicker(panel, models) : ballot(panel);
    panel.mid = await this.send(target, "interactive", render, panel.id);
    return this.db.put("panel", panel.id, panel);
  }
  async reaction(input, emoji) {
    if (!input.mid) return;
    await this.serialize("badge:" + input.mid, () =>
      this.soft(input.sid, async () => {
        const rid = this.db.get("badge", input.mid);
        if (rid)
          await this.soft(input.sid, () => this.port.unreact(input.mid, rid));
        this.db.delete("badge", input.mid);
        const next = await this.port.react(input.mid, emoji);
        if (next && ["THINKING", "OneSecond"].includes(emoji))
          this.db.put("badge", input.mid, next);
      }),
    );
  }
  serialize(key, fn) {
    const next = (this.lanes.get(key) || Promise.resolve())
      .catch(() => {})
      .then(fn);
    this.lanes.set(key, next);
    return next.finally(() => {
      if (this.lanes.get(key) === next) this.lanes.delete(key);
    });
  }
  async update(panel, models) {
    return this.serialize(panel.mid, () =>
      this.soft(panel.sid, () => {
        const p = this.db.get("panel", panel.id);
        return this.port.patch(
          p.mid,
          p.kind === "model" ? modelPicker(p, models) : ballot(p),
        );
      }),
    );
  }
  async paint(r, force = false) {
    if (r.quiet) return;
    if (!force && Date.now() - r.painted < 1100) return;
    r.painted = Date.now();
    return this.serialize(r.sid, () =>
      this.soft(r.sid, async () => {
        const previous = this.db.get("lastCard", r.sid);
        const card = progress(
          r,
          this.db.list("job", r.sid).filter((x) => x.active),
        );
        let mid = r.mid;
        if (!mid && r.source !== "chat") mid = previous;
        if (mid) {
          try {
            await this.port.patch(mid, card);
          } catch (err) {
            if (r.mid) throw err;
            mid = null;
          }
        }
        if (!mid)
          mid = await this.send(r, "interactive", card, "progress:" + r.id);
        if (previous && previous !== mid)
          await this.soft(r.sid, () => this.port.recall(previous));
        this.db.put("lastCard", r.sid, mid);
        r.mid = mid;
        this.db.put("run", r.id, r);
      }),
    );
  }
}
