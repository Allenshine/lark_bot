import { approvedPages, forgetPageGrants } from "./knowledge-grants.js";
import { clip, hash, now } from "./store.js";
import { SearchIndex, searchSnapshots } from "./search-index.js";
export class Library {
  constructor(db) {
    this.db = db;
    this.index = new SearchIndex(db);
  }
  save(sid, speaker, name, text, kind = "note", origin = null, sections) {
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
      sections,
    };
    const publish = () => {
      this.db.put("revision", key + "@" + item.version, item, key);
      this.db.put("page", key, item);
      this.index.replace(item);
      this.db.log(sid, "knowledge.saved", { key, name, version: item.version });
    };
    if (this.db.db.isTransaction) publish();
    else this.db.transaction(publish);
    return item;
  }
  list(sid) {
    return [
      ...this.db.list("page", sid),
      ...this.db.list("page", "*"),
      ...this.pinned(sid),
    ];
  }
  directory(sid) {
    const pages = this.db.rows(
      "SELECT key,json_extract(body,'$.name') title,json_extract(body,'$.kind') kind FROM objects WHERE category='page' AND scope IN (?,'*') ORDER BY updated DESC LIMIT 30",
      sid,
    );
    return [
      ...pages,
      ...this.pinned(sid)
        .slice(0, 15)
        .map((p) => ({ key: p.key, title: p.name, kind: p.kind })),
    ];
  }
  search(sid, query, limit = 6) {
    const local = this.index.query(sid, query, limit);
    return [...local, ...searchSnapshots(this.pinned(sid), query)]
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }
  pinned(sid) {
    const approved = approvedPages(this.db, sid);
    if (!sid?.includes("/")) return approved;
    const chat = sid.split("/")[0];
    return this.db
      .list("topicPin", chat)
      .map((x) => {
        const page = this.db.get("revision", x.key + "@" + x.version);
        if (page?.sid === chat && this.db.get("page", x.key)?.sid === chat)
          return { ...page, shared: true };
      })
      .filter(Boolean)
      .concat(approved);
  }
  pin(m, key, on) {
    if (m.dm || m.root || m.sid !== m.chat || !["on", "off"].includes(on))
      throw Error("请在群主流使用 /wiki topics 编号 on 或 off");
    const item = this.read(m.sid, key);
    if (item.sid !== m.sid || !["note", "skill", "sop"].includes(item.kind))
      throw Error("只支持当前群的笔记、手册和已发布流程");
    if (on === "on")
      this.db.put("topicPin", key, { key, version: item.version, sid: m.sid });
    else this.db.delete("topicPin", key);
    this.db.log(m.sid, "knowledge.sharing", {
      key,
      version: item.version,
      user: m.speaker,
      on,
    });
    return item;
  }
  read(sid, key, version) {
    const pinned = this.pinned(sid).find((x) => x.key === key);
    if (pinned && (!version || Number(version) === pinned.version))
      return pinned;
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
    this.db.transaction(() => {
      this.db.delete("topicPin", key);
      forgetPageGrants(this.db, key);
      this.db.delete("page", key);
    });
  }
}
