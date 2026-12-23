import { publicView } from "./run-card.js";
import { rememberReceipt } from "./relay-context.js";
import { postSummary } from "./typography.js";
import { clean, uid, clip } from "./store.js";
import { posts, nonce } from "./message.js";
import { progress, ballot, modelPicker } from "./cards.js";

export class Delivery {
  constructor(db, port, checks) {
    this.checks = checks;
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
    this.db.transaction(() => {
      this.db.put("posted", key, { mid });
      if (type === "post" && back && back.sid !== target.sid)
        rememberReceipt(this.db, target, mid, postSummary(body));
      this.db.put("out", mid, {
        sid: target.sid,
        chat: target.chat,
        root: target.root,
        mid,
        back,
        text: clip(
          postSummary(body) || body.header?.title?.content || type,
          320,
        ),
        at: Date.now(),
      });
      this.db.log(target.sid, "sent", { mid, type });
    });
    if (type === "interactive") this.checks?.mark("card");
    if (type === "post") {
      this.checks?.mark("reply");
      if (target.root) this.checks?.mark("replyInThread");
    }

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
        if (next) this.checks?.mark("emoji");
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
  stage(panel) {
    this.db.put("panel", panel.id, panel);
    this.db.put("panelRefresh", panel.id, {
      id: panel.id,
      sid: panel.sid,
      revision: uid(),
      attempts: 0,
      due: Date.now(),
    });
  }
  async retryUpdates(models) {
    const rows = this.db
      .list("panelRefresh", null, -1)
      .filter((x) => x.due <= Date.now() && !this.lanes.has("panel:" + x.id))
      .slice(0, 8);
    await Promise.all(rows.map((x) => this.update(x, models)));
  }
  async update(panel, models) {
    const { db } = this;
    return this.serialize("panel:" + panel.id, async () => {
      const row = db.get("panelRefresh", panel.id),
        p = db.get("panel", panel.id);
      if (!row) return;
      if (!p || p.state === "cancelled" || db.get("removed", p.chat)) {
        db.delete("panelRefresh", row.id);
        return;
      }
      const current = () =>
        db.get("panelRefresh", row.id)?.revision === row.revision;
      try {
        const card = p.kind === "model" ? modelPicker(p, models) : ballot(p);
        await this.port.patch(p.mid, card);
        this.checks?.mark("refresh");
        if (current()) {
          db.delete("panelRefresh", row.id);
          db.delete("stalePanel", row.id);
        }
      } catch (err) {
        if (!current()) return;
        row.attempts++;
        const reason = clean(err.message);
        db.log(row.sid, "delivery.warning", {
          panel: row.id,
          attempt: row.attempts,
          reason,
        });
        if (row.attempts >= 6) {
          db.delete("panelRefresh", row.id);
          db.put("stalePanel", row.id, { ...row, reason });
          return;
        }
        row.due = Date.now() + 1000 * 2 ** row.attempts;
        db.put("panelRefresh", row.id, row);
      }
    });
  }
  renderProgress(r) {
    return progress(
      r,
      this.db.list("job", r.sid, -1).filter((x) => x.active),
      publicView(this.db, r),
    );
  }
  async paint(r, force = false) {
    if (r.quiet) return;
    if (!force && Date.now() - r.painted < 1100) return;
    r.painted = Date.now();
    return this.serialize(r.sid, () =>
      this.soft(r.sid, async () => {
        const previous = this.db.get("lastCard", r.sid);
        const card = this.renderProgress(r);
        let mid = r.mid;
        if (!mid && r.source !== "chat") mid = previous;
        if (mid) {
          try {
            await this.port.patch(mid, card);
            this.checks?.mark("refresh");
          } catch (err) {
            if (r.mid && r.state === "running") throw err;
            this.db.log(
              r.sid,
              "delivery.warning",
              { message: clean(err.message), action: "replace" },
              r.id,
            );
            mid = null;
          }
        }
        if (!mid)
          mid = await this.send(
            r,
            "interactive",
            card,
            "progress:" + r.id + (r.mid ? ":replacement" : ""),
          );
        if (previous && previous !== mid)
          await this.soft(r.sid, () => this.port.recall(previous));
        this.db.put("lastCard", r.sid, mid);
        r.mid = mid;
        this.db.put("run", r.id, r);
      }),
    );
  }
}
