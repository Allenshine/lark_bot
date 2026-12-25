import { now } from "./store.js";

// Only read operations can be attempted again after an unknown result.
const repeatable = new Set([
  "history",
  "search",
  "read_page",
  "list_manuals",
  "read_manual",
  "search_project",
  "read_project",
  "compare_project",
  "files",
  "read_file",
  "count_tokens",
  "tasks",
  "read_doc",
  "review",
  "parallel",
]);

export class Checkpoint {
  constructor(engine, slot) {
    this.db = engine.db;
    this.tools = engine.tools;
    this.slot = slot;
    this.run = slot.run;
  }
  get previous() {
    const row = this.db.get("snapshot", this.run.resuming || "");
    if (!row || row.sid !== this.run.sid || row.speaker !== this.run.speaker)
      return null;
    return row;
  }
  save() {
    const { messages, files, history, inbox, remaining, started, answer } =
      this.slot;
    if (!messages) return;
    this.db.put("snapshot", this.run.id, {
      version: 1,
      sid: this.run.sid,
      speaker: this.run.speaker,
      messages,
      history,
      inbox,
      remaining,
      started,
      answer,
      keys: this.run.keys,
      people: this.run.people,
      files: files.map(({ name, mime }) => ({ name, mime })),
      feedback: this.run.feedback,
      sources: this.run.sources,
      at: now(),
    });
  }
  async restore(row) {
    const slot = this.slot;
    const { run } = this;
    slot.files = await Promise.all(
      row.files.map(async (f) => ({
        ...f,
        file: await this.tools.path(run.sid, f.name),
      })),
    );
    slot.messages = row.messages;
    slot.history = row.history;
    slot.inbox = [...row.inbox, ...slot.inbox];
    slot.remaining = row.remaining;
    slot.answer = row.answer;
    run.feedback = row.feedback;
    run.sources = row.sources || [];
    run.people = [...new Set([...(row.people || []), ...(run.people || [])])];
    if (
      row.started &&
      slot.remaining.length &&
      !repeatable.has(row.started.name)
    ) {
      const call = slot.remaining.shift();
      slot.messages.push({
        role: "tool",
        tool_call_id: call.id,
        content:
          "上次执行时服务断开，无法确认是否成功。请向用户说明，核实前禁止重复执行该动作。",
      });
      this.db.log(run.sid, "tool.unknown", { name: call.name }, run.id);
      run.uncertain = true;
    }
    this.save();
    this.db.log(
      run.sid,
      "resume",
      { from: run.resuming, queued: slot.remaining.length },
      run.id,
    );
  }
  begin(call) {
    this.slot.started = { id: call.id, name: call.name };
    this.save();
  }
  complete(call, content) {
    this.slot.messages.push({ role: "tool", tool_call_id: call.id, content });
    this.slot.started = null;
    this.slot.remaining.shift();
    this.save();
  }
  clear() {
    this.db.delete("snapshot", this.run.id);
    if (this.run.resuming) this.db.delete("snapshot", this.run.resuming);
  }
}

export function restoreInterrupted(db, run, attempts) {
  if (!run || run.state !== "running") return false;
  const snap = db.get("snapshot", run.id);
  if (
    !snap ||
    snap.version !== 1 ||
    attempts >= 3 ||
    (snap.started && !repeatable.has(snap.started.name))
  )
    return false;
  return db.transaction(() => {
    const [key, ...extras] = snap.keys;
    const original = db.get("request", run.id);
    if (!original || original.key !== key) return false;
    const pending = {
      ...original,
      source: "recover",
      provenance: original.provenance || original.source,
      resuming: run.id,
    };
    db.run(
      "UPDATE queue SET state='pending',body=?,due=? WHERE key=? AND state='active'",
      JSON.stringify(pending),
      now(),
      key,
    );
    db.finish(extras, "joined");
    db.put("run", run.id, {
      ...run,
      state: "stopped",
      retried: true,
      end: now(),
    });
    db.log(run.sid, "recovery.resume", { attempts }, run.id);
    return true;
  });
}
