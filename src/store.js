import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID, createHash } from "node:crypto";

export const uid = () => randomUUID();
export const hash = (value) => createHash("sha256").update(value).digest("hex");
export const id = () => uid().slice(0, 12);
export const now = () => Date.now();
export const clip = (s, n = 240) =>
  String(s ?? "").length > n ? String(s).slice(0, n) + "…" : String(s ?? "");
export function redactAccess(s) {
  return String(s ?? "").replace(
    /(?:join|ops)_[A-Za-z0-9_-]{43}/g,
    "[已隐藏登录凭据]",
  );
}
export function clean(s, limit = 600) {
  return clip(
    redactAccess(s)
      .replace(
        /(?:Bearer\s+|sk-|gh[pousr]_|github_pat_|t-)[a-zA-Z0-9_./+-]{12,}/gi,
        "[redacted]",
      )
      .replace(
        /(password|token|secret|api.key)\s*[=:]\s*\S+/gi,
        "$1=[redacted]",
      ),
    limit,
  );
}
// Keep the delivery address and permissions unchanged while isolating execution.
export function executionKey(item) {
  return item.fresh && item.job
    ? JSON.stringify([item.sid, item.job])
    : item.sid;
}
export function address(chat, root = "") {
  return { chat, root, sid: root ? chat + "/" + root : chat };
}
export function openStore(dir) {
  if (dir === ":memory:") return new Store(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return new Store(join(dir, "state.sqlite"));
}
export class Store {
  constructor(filename) {
    this.db = new DatabaseSync(filename);
    this.db.exec(`
   PRAGMA journal_mode=WAL;
   PRAGMA busy_timeout=5000;
   CREATE TABLE IF NOT EXISTS objects(
    category TEXT NOT NULL, key TEXT NOT NULL, body TEXT NOT NULL,
    scope TEXT NOT NULL, updated INTEGER NOT NULL,
    PRIMARY KEY(category,key)
   );
   CREATE INDEX IF NOT EXISTS scoped ON objects(category,scope,updated DESC);
   CREATE INDEX IF NOT EXISTS recent ON objects(category,updated DESC);
   CREATE TABLE IF NOT EXISTS journal(
    seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, sid TEXT NOT NULL,
    run TEXT NOT NULL, event TEXT NOT NULL, payload TEXT NOT NULL
   );
   CREATE INDEX IF NOT EXISTS timeline ON journal(sid,seq);
   CREATE INDEX IF NOT EXISTS rounds ON journal(run,seq);
   CREATE TABLE IF NOT EXISTS queue(
    seq INTEGER PRIMARY KEY, key TEXT UNIQUE NOT NULL, sid TEXT NOT NULL, body TEXT NOT NULL,
    state TEXT NOT NULL, due INTEGER NOT NULL, attempts INTEGER DEFAULT 0, stamp INTEGER NOT NULL
   );
   CREATE INDEX IF NOT EXISTS waiting ON queue(state,due);
   CREATE TABLE IF NOT EXISTS usage(
    seq INTEGER PRIMARY KEY, at INTEGER NOT NULL,sid TEXT NOT NULL,
    speaker TEXT NOT NULL, payer TEXT NOT NULL, model TEXT NOT NULL,
    run TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL, cached INTEGER NOT NULL
   );
   CREATE INDEX IF NOT EXISTS bills ON usage(payer,at);
  `);
  }
  run(sql, ...args) {
    return this.db.prepare(sql).run(...args);
  }
  rows(sql, ...args) {
    return this.db.prepare(sql).all(...args);
  }
  first(sql, ...args) {
    return this.db.prepare(sql).get(...args);
  }
  transaction(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      if (out instanceof Promise) throw Error("事务不能跨异步操作");
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  get(type, key, fallback = null) {
    const row = this.first(
      "SELECT body FROM objects WHERE category=? AND key=?",
      type,
      key,
    );
    return row ? JSON.parse(row.body) : fallback;
  }
  put(type, key, value, scope = value?.sid || "") {
    if (type === "job") {
      const prev = this.get(type, key);
      if (
        !prev ||
        ["sid", "active", "paused", "prompt"].some((k) => prev[k] !== value[k])
      ) {
        for (const sid of new Set([scope, prev?.sid].filter(Boolean)))
          this.put("jobOverlay", sid, {
            sid,
            revision: uid(),
            attempts: 0,
            due: now(),
          });
      }
    }
    this.run(
      "INSERT OR REPLACE INTO objects VALUES (?,?,?,?,?)",
      type,
      key,
      JSON.stringify(value),
      scope,
      now(),
    );
    return value;
  }
  delete(type, key) {
    return this.run("DELETE FROM objects WHERE category=? AND key=?", type, key)
      .changes;
  }
  list(type, scope = null, limit = 500) {
    return this.rows(
      "SELECT body FROM objects WHERE category=? AND (? IS NULL OR scope=?) ORDER BY updated DESC,rowid DESC LIMIT ?",
      type,
      scope,
      scope,
      limit,
    ).map((r) => JSON.parse(r.body));
  }
  log(sid, event, payload = {}, run = "") {
    this.run(
      "INSERT INTO journal(at,sid,run,event,payload) VALUES(?,?,?,?,?)",
      now(),
      sid,
      run,
      event,
      JSON.stringify(payload),
    );
  }
  trace({ sid = null, run = null, q = "", after = 0, limit = 200 } = {}) {
    return this.rows(
      `SELECT * FROM journal WHERE (? IS NULL OR sid=?) AND (? IS NULL OR run=?)
    AND seq>? AND instr(lower(payload),lower(?))>0 ORDER BY seq DESC LIMIT ?`,
      sid,
      sid,
      run,
      run,
      after,
      q,
      limit,
    )
      .reverse()
      .map((r) => ({ ...r, payload: JSON.parse(r.payload) }));
  }
  record(run, usage) {
    const { sid, speaker, payer, model } = run;
    this.run(
      "INSERT INTO usage(at,sid,speaker,payer,model,run,input,output,cached) VALUES(?,?,?,?,?,?,?,?,?)",
      now(),
      sid,
      speaker,
      payer,
      model,
      run.id,
      usage.input || 0,
      usage.output || 0,
      usage.cached || 0,
    );
  }
  totals(filter = {}) {
    const { payer = null, speaker = null, sid = null, from = 0 } = filter;
    return this.rows(
      `SELECT sid, speaker,payer,model,date(at/1000,'unixepoch','localtime') day,
   count(distinct run) rounds, sum(input) input, sum(output) output, sum(cached) cached
   FROM usage WHERE at>=? AND (? IS NULL OR payer=?) AND (? IS NULL OR speaker=?)
    AND (? IS NULL OR sid=?) GROUP BY sid,speaker,payer,model,day ORDER BY day DESC`,
      from,
      payer,
      payer,
      speaker,
      speaker,
      sid,
      sid,
    );
  }
  enqueue(input, due = now()) {
    return !!this.run(
      "INSERT OR IGNORE INTO queue(key,sid,body,state,due,stamp) VALUES(?,?,?,'pending',?,?)",
      input.key,
      input.sid,
      JSON.stringify(input),
      due,
      now(),
    ).changes;
  }
  pending() {
    return this.rows(
      `SELECT * FROM queue AS q WHERE state='pending' AND due<=? AND
   NOT EXISTS(SELECT 1 FROM queue b WHERE b.sid=q.sid AND b.state='pending' AND b.seq<q.seq AND b.due<=?
    AND (CASE WHEN json_extract(b.body,'$.fresh') THEN json_extract(b.body,'$.job') END)
     IS (CASE WHEN json_extract(q.body,'$.fresh') THEN json_extract(q.body,'$.job') END))
   ORDER BY seq`,
      now(),
      now(),
    ).map((r) => JSON.parse(r.body));
  }
  claim(key) {
    return !!this.run(
      "UPDATE queue SET state='active',stamp=?,attempts=attempts+1 WHERE key=? AND state='pending'",
      now(),
      key,
    ).changes;
  }
  finish(keys, state = "done") {
    for (const k of keys)
      this.run("UPDATE queue SET state=?,stamp=? WHERE key=?", state, now(), k);
  }
  prune() {
    const day = 86400000;
    this.run(
      "DELETE FROM queue WHERE state IN ('done','failed','joined','cancelled') AND stamp<?",
      now() - 7 * day,
    );
    this.run(
      "DELETE FROM objects WHERE category IN ('delivery','click','incoming','out','matched','replyChain','feedAnchor','posted','panel','hook','snapshot','proxy','accepted','command') AND updated<?",
      now() - 14 * day,
    );
    this.run(
      "DELETE FROM objects WHERE category='forward' AND updated<?",
      now() - 60000,
    );
    this.run(
      "DELETE FROM objects WHERE category='picture' AND updated<?",
      now() - day,
    );
    this.run("DELETE FROM journal WHERE at<?", now() - 90 * day);
  }
  close() {
    this.db.close();
  }
}
