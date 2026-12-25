import { resolve } from "./resources.js";
import { replyParts, controls } from "./reply-parts.js";
import { publicView } from "./run-card.js";
import { rememberReceipt } from "./relay-context.js";
import { postSummary } from "./typography.js";
import { executionKey, clean, uid, clip } from "./store.js";
import { posts, nonce } from "./message.js";
import { progress, ballot, modelPicker } from "./cards.js";

function bindContinuation(target, panel) {
  if (
    target.fresh &&
    target.job &&
    ["choice", "quick", "ack", "mark"].includes(panel.kind)
  ) {
    panel.continuation = {
      job: target.job,
      task: target.task,
      owner: target.speaker,
      quota: target.quota,
      goal: target.goal || target.title,
    };
  }
  return panel;
}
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
        type,
        back,
        text: clip(
          postSummary(body) ||
            body.header?.title?.content ||
            body.config?.summary?.content ||
            type,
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
  async rich(target, text, key = uid(), back = null) {
    const parts = replyParts(text);
    if (parts.length === 1 && parts[0].text !== undefined)
      return this.text(target, text, key, back);
    const ids = [];
    for (const [n, part] of parts.entries()) {
      const step = key + ":part:" + n;
      if (part.text !== undefined) {
        ids.push(...(await this.text(target, part.text, step, back)));
        continue;
      }
      if (part.picture) {
        const data = resolve(this.db, target, part);
        if (data) ids.push(await this.send(target, "image", data, step, back));
        else
          ids.push(
            ...(await this.text(
              target,
              "[图片已失效或不属于此会话]",
              step,
              back,
            )),
          );
        continue;
      }
      const panel = bindContinuation(target, controls(target, part, step));
      const old = this.db.get("panel", panel.id);
      if (old) {
        ids.push(old.mid);
        continue;
      }
      panel.mid = await this.send(
        target,
        "interactive",
        ballot(panel),
        step,
        back,
      );
      this.db.put("panel", panel.id, panel);
      ids.push(panel.mid);
    }
    return ids;
  }
  async panel(target, panel, models) {
    bindContinuation(target, panel);
    const render =
      panel.kind === "model" ? modelPicker(panel, models) : ballot(panel);
    panel.mid = await this.send(
      panel.kind === "model" ? { ...target, replyCard: true } : target,
      "interactive",
      render,
      panel.id,
    );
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
    await Promise.all(
      ["jobOverlay", "pendingRecall"].flatMap((kind) =>
        this.db
          .list(kind, null, -1)
          .filter((row) => row.due <= Date.now() && !this.lanes.has(row.sid))
          .slice(0, 6)
          .map((row) =>
            this.serialize(row.sid, () => this.maintain(kind, row)),
          ),
      ),
    );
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
  async maintain(kind, row) {
    const { db } = this;
    const key = row.mid || row.sid;
    const current = () => db.get(kind, key)?.revision === row.revision;
    if (!current()) return;
    const latest = db.get("lastCard", row.sid);
    try {
      if (kind === "pendingRecall") {
        if (row.mid !== latest) await this.port.recall(row.mid);
      } else {
        const r = db.get("run", db.get("lastRun", row.sid, ""));
        if (
          r?.mid &&
          r.mid === latest &&
          !r.quiet &&
          !db.get("removed", r.chat) &&
          !db.get("quiet", r.chat)
        )
          await this.port.patch(r.mid, this.renderProgress(r));
      }
    } catch (err) {
      if (!current()) return;
      db.log(row.sid, "delivery.warning", {
        action: kind,
        message: clean(err.message),
      });
      if (++row.attempts < 5)
        return db.put(kind, key, {
          ...row,
          due: Date.now() + 1000 * 2 ** row.attempts,
        });
    }
    if (current()) db.delete(kind, key);
  }
  async retire(sid, mid) {
    const row = this.db.put("pendingRecall", mid, {
      sid,
      mid,
      revision: uid(),
      attempts: 0,
      due: Date.now(),
    });
    await this.maintain("pendingRecall", row);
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
    if (!force && (this.lanes.has(r.sid) || Date.now() - r.painted < 1100))
      return;
    r.painted = Date.now();
    return this.serialize(r.sid, () =>
      this.soft(r.sid, async () => {
        const previous = this.db.get("lastCard", executionKey(r));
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
        this.db.put("lastCard", executionKey(r), mid);
        if (previous && previous !== mid) await this.retire(r.sid, previous);
        r.mid = mid;
        this.db.put("run", r.id, r);
      }),
    );
  }
}
