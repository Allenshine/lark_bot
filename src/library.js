import { clip, hash, now } from "./store.js";
export function tokens(s) {
  return [
    ...new Set(
      [...s.toLowerCase().matchAll(/[a-z\d_-]+|[\p{Script=Han}]/gu)].map(
        (x) => x[0],
      ),
    ),
  ].slice(0, 80);
}
export class Library {
  constructor(db) {
    this.db = db;
  }
  save(sid, speaker, name, text, kind = "note", origin = null) {
    if (!name || name.length > 100 || !text?.trim())
      throw Error("请指定标题和非空正文");
    const key = hash([sid, kind, name].join("\n")).slice(0, 16);
    const old = this.db.get("page", key) || this.db.list("revision", key, 1)[0];
    if (
      old?.origin &&
      origin !== old.origin &&
      (kind !== "source" || this.db.get("source", old.origin))
    )
      throw Error("外部文档只读，请从来源刷新");
    const item = {
      key,
      name,
      kind,
      sid,
      speaker,
      text: clip(text, 80000),
      version: (old?.version || 0) + 1,
      updated: now(),
      origin,
    };
    const publish = () => {
      this.db.put("revision", key + "@" + item.version, item, key);
      this.db.put("page", key, item);
      this.db.log(sid, "knowledge.saved", { key, name, version: item.version });
    };
    if (this.db.db.isTransaction) publish();
    else this.db.transaction(publish);
    return item;
  }
  list(sid) {
    return [...this.db.list("page", sid), ...this.db.list("page", "*")];
  }
  search(sid, query, limit = 6) {
    const words = tokens(query);
    return this.list(sid)
      .map((page) => {
        const title = page.name.toLowerCase();
        const text = page.text.toLowerCase();
        let score = 0,
          pos = Infinity;
        for (const word of words) {
          if (title.includes(word)) score += 5;
          const index = text.indexOf(word);
          if (index !== -1) {
            score++;
            pos = Math.min(pos, index);
          }
        }
        if (title === query.toLowerCase()) score += 50;
        const start = Number.isFinite(pos) ? Math.max(0, pos - 120) : 0;
        return {
          key: page.key,
          title: page.name,
          score,
          kind: page.kind,
          excerpt: clip(page.text.slice(start), 1200),
        };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }
  read(sid, key, version) {
    const page = version
      ? this.db.get("revision", key + "@" + version)
      : this.db.get("page", key);
    if (!page || ![sid, "*"].includes(page.sid))
      throw Error("找不到当前会话的条目");
    return page;
  }
  restore(sid, key, version, speaker) {
    const p = this.read(sid, key, version);
    if (p.sid !== sid || p.origin || p.kind === "sop")
      throw Error("不能修改只读条目");
    return this.save(sid, speaker, p.name, p.text, p.kind);
  }
  remove(sid, key) {
    const page = this.read(sid, key);
    if (page.kind === "source") throw Error("请使用 /source remove 注销来源");
    if (page.sid !== sid) throw Error("不能移除共享知识");
    this.db.delete("page", key);
  }
}
