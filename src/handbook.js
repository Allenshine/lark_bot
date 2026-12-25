import { forgetPageGrants } from "./knowledge-grants.js";
import { documentText } from "./file-text.js";
import { id, hash, now, clean } from "./store.js";

const safePath = /^[\p{L}\d._-]+(?:\/[\p{L}\d._-]+)*$/u;
function gitPath(raw) {
  const [owner, repo, ...parts] = raw.split("/");
  if (
    !owner ||
    !repo ||
    !parts.length ||
    !safePath.test(raw) ||
    [owner, repo, ...parts].some((x) => x === "." || x === "..")
  )
    throw Error("请用 owner/repository/path 指定仓库与文件路径");
  return { repo: owner + "/" + repo, path: parts.join("/") };
}
function key(sid, kind, title) {
  return hash([sid, kind, title].join("\n")).slice(0, 16);
}
function github(config, repo, path, transport) {
  if (!config.REVIEW_REPOS.includes(repo))
    throw Error("此 GitHub 仓库没有加入允许列表");
  const headers = { Accept: "application/vnd.github+json" };
  if (config.GITHUB_TOKEN)
    headers.Authorization = "Bearer " + config.GITHUB_TOKEN;
  const url = "https://api.github.com/repos/" + repo + "/" + path;
  return transport(url, {
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  }).then(async (res) => {
    if (!res.ok) throw Error("知识来源返回 HTTP " + res.status);
    const text = await res.text();
    if (Buffer.byteLength(text) > 1400000) throw Error("来源列表或文件过大");
    return JSON.parse(text);
  });
}
function markdownFile(file) {
  if (
    file.type !== "file" ||
    file.encoding !== "base64" ||
    file.size > 80000 ||
    !file.content
  )
    throw Error("需指定小于 80 KB 的非空文本文件");
  const content = Buffer.from(file.content, "base64");
  if (content.includes(0) || content.length > 80000)
    throw Error("超出文本文件限制");
  return new TextDecoder("utf-8", { fatal: true }).decode(content);
}
export async function readSource(engine, s, transport = fetch, sections = []) {
  if (s.kind === "doc") return engine.port.document(s.ref);
  if (s.kind === "file") {
    const bytes = await engine.tools.read(s.sid, s.ref);
    return documentText(s.ref, bytes);
  }
  const { repo, path } = gitPath(s.ref);
  const get = (endpoint) => github(engine.config, repo, endpoint, transport);
  const read = (p) =>
    get("contents/" + p.split("/").map(encodeURIComponent).join("/"));
  if (s.kind === "git") {
    if (!/\.(md|txt|mdx)$/i.test(path))
      throw Error("仅可导入 Markdown 和纯文本");
    return markdownFile(await read(path));
  }
  if (s.kind === "skill") {
    const text = markdownFile(await read(path + "/SKILL.md"));
    sections.push({
      path: "SKILL.md",
      start: 1,
      length: text.split("\n").length,
    });
    return text;
  }
  if (s.kind === "tree" || s.kind === "group")
    return collection(get, path, s.kind === "tree", sections);
  throw Error("不支持的来源类型");
}
async function collection(get, path, recursive, sections) {
  const validSha = (value) => /^[a-f0-9]{40}$/.test(value);
  let sha = "HEAD";
  const directory = async (recursive) => {
    const result = await get(
      "git/trees/" + sha + (recursive ? "?recursive=1" : ""),
    );
    if (
      result.truncated ||
      !Array.isArray(result.tree) ||
      (sha !== "HEAD" && result.sha !== sha)
    )
      throw Error("手册目录不完整，请指定更小的目录");
    return result.tree;
  };
  for (const part of path.split("/")) {
    const folder = (await directory(false)).find(
      (x) => x.type === "tree" && x.path === part,
    );
    if (!folder || !validSha(folder.sha) || part.startsWith("."))
      throw Error("找不到指定的可读目录");
    sha = folder.sha;
  }
  const items = (await directory(true))
    .filter((x) => {
      if (
        x.type !== "blob" ||
        !["100644", "100755"].includes(x.mode) ||
        !safePath.test(x.path)
      )
        return false;
      const parts = x.path.split("/");
      return (
        parts.pop() === "SKILL.md" &&
        parts.every((name) => !name.startsWith(".")) &&
        (recursive || (parts.length === 1 && /^[\w-]+$/.test(parts[0])))
      );
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (!items.length || items.length > 20)
    throw Error("请选择包含 1 到 20 份手册的目录");
  if (items.some((x) => !validSha(x.sha) || x.size > 80000))
    throw Error("手册条目无效或过大");
  const result = [];
  const ranges = [];
  let start = 2;
  for (const item of items) {
    const blob = await get("git/blobs/" + item.sha);
    if (blob.sha !== item.sha) throw Error("手册版本不匹配");
    const data = markdownFile({ ...blob, type: "file" });
    const length = data.split("\n").length;
    ranges.push({ path: item.path, start, length });
    const title = item.path.replace(/\/SKILL\.md$/, "");
    result.push("## " + title + "\n" + data);
    start += length + 2;
  }
  sections.push(...ranges);
  return result.join("\n\n");
}

export class Handbook {
  constructor(engine, load = readSource) {
    this.e = engine;
    this.db = engine.db;
    this.load = load;
    this.busy = new Set();
  }
  async register(m, kind, ref, name) {
    if (!m.dm || !this.e.admin(m.speaker))
      throw Error("请在管理员私聊中登记外部来源");
    if (!name || name.length > 90 || !ref || ref.length > 240)
      throw Error("请提供标题及来源");
    if (kind === "doc" && !/^[A-Za-z0-9]+$/.test(ref))
      throw Error("请输入飞书文档编号");
    const row = {
      id: id(),
      sid: m.sid,
      speaker: m.speaker,
      name,
      kind,
      ref,
      active: kind !== "file",
      errors: 0,
    };
    const old = this.db.get("page", key(m.sid, "source", name));
    if (old) throw Error("已存在同名外部来源");
    await this.refresh(row);
    return row;
  }
  async refresh(row) {
    const lock = row.sid + "/" + row.name;
    if (this.busy.has(lock)) throw Error("此来源正在刷新");
    this.busy.add(lock);
    try {
      if (
        !this.e.admin(row.speaker) ||
        !this.e.allowed(
          row.speaker,
          this.db.get("session", row.sid)?.chat || row.sid,
        )
      )
        throw Error("登记人权限已变化");
      const sections = [];
      const text = await this.load(this.e, row, undefined, sections);
      if (!text.trim() || text.length > 80000)
        throw Error("来源为空或超过 80000 字");
      const saved = this.db.get("source", row.id);
      if (row.page && !saved) throw Error("此来源已被移除");
      const changed =
        row.hash !== hash(text) ||
        !this.db.get("page", row.page || "") ||
        (sections.length > 0 && !this.db.get("page", row.page || "")?.sections);
      if (changed) {
        const page = this.e.library.save(
          row.sid,
          row.speaker,
          row.name,
          text,
          "source",
          row.id,
          sections.length ? sections : undefined,
        );
        row.page = page.key;
        row.hash = hash(text);
        row.version = page.version;
      }
      row.last = now();
      row.next = now() + 6 * 3600000;
      row.errors = 0;
      row.error = null;
      this.db.put("source", row.id, row);
      this.db.log(row.sid, "source.refresh", { id: row.id, changed });
      return changed;
    } finally {
      this.busy.delete(lock);
    }
  }
  async tick() {
    const next = this.db
      .list("source", null, -1)
      .filter(
        (x) =>
          x.active && x.next <= now() && !this.busy.has(x.sid + "/" + x.name),
      )
      .slice(0, 3);
    for (const row of next) {
      try {
        await this.refresh(row);
      } catch (err) {
        if (!this.db.get("source", row.id)) continue;
        row.errors++;
        row.next = now() + 60000 * Math.min(180, 2 ** Math.min(row.errors, 8));
        row.error = clean(err.message);
        this.db.put("source", row.id, row);
        this.db.log(row.sid, "source.failed", {
          id: row.id,
          message: row.error,
        });
      }
    }
  }
  async source(m, arg, reply) {
    if (!m.dm || !this.e.admin(m.speaker)) throw Error("请使用管理员私聊");
    const [head, name] = arg.split("|").map((x) => x.trim());
    const [kind, ref] = head.split(/\s+/);
    if (!kind || kind === "list")
      return reply(
        this.db
          .list("source", m.sid)
          .map(
            (s) =>
              s.id +
              " " +
              s.kind +
              " " +
              s.name +
              " · v" +
              s.version +
              (s.error ? "　" + s.error : "") +
              " " +
              (this.db.get("sourceNote", s.id)?.purpose || ""),
          )
          .join("\n") ||
          "还没有来源。使用 /source git owner/repo/README.md | 名称 导入。",
      );
    if (kind === "refresh" && (!ref || ref === "all")) {
      const results = [];
      for (const item of this.db
        .list("source", m.sid, -1)
        .filter((x) => x.active)) {
        try {
          results.push(
            item.name + ((await this.refresh(item)) ? " 已更新" : " 无变化"),
          );
        } catch {
          results.push(item.name + " 同步失败，保留原版本");
        }
      }
      return reply(results.join("\n") || "暂无可刷新的来源");
    }
    if (kind === "describe") {
      const row = this.db.get("source", ref || "");
      if (!row || row.sid !== m.sid) throw Error("来源不存在");
      const [, purpose, hint = ""] = arg.split("|").map((s) => s.trim());
      if (
        !purpose ||
        purpose.length > 160 ||
        hint.length > 320 ||
        clean(purpose + hint) !== purpose + hint
      )
        throw Error("使用 /source describe 编号 | 用途 | 使用提示");
      this.db.put("sourceNote", row.id, {
        sid: row.sid,
        page: row.page,
        purpose,
        hint,
      });
      return reply("已更新 " + row.name + " 的用途与提示，资料版本不变");
    }
    if (["refresh", "remove"].includes(kind)) {
      const row = this.db.get("source", ref || "");
      if (!row || row.sid !== m.sid) throw Error("来源不存在");
      if (kind === "refresh")
        return reply(
          (await this.refresh(row)) ? "已同步新版本" : "内容没有变化",
        );
      this.db.transaction(() => {
        this.db.delete("source", row.id);
        this.db.delete("sourceNote", row.id);
        forgetPageGrants(this.db, row.page);
        this.db.delete("page", row.page);
      });
      return reply("已停止同步并移出目录");
    }
    const row = await this.register(m, kind, ref, name);
    return reply(
      "已登记 " + row.name + " · " + row.id + "\n内容编号 " + row.page,
    );
  }
  draft(sid, draftId) {
    const item = this.db.get("proposal", draftId || "");
    if (!item || item.sid !== sid) throw Error("找不到当前会话的手册草稿");
    return item;
  }
  async submit(input, title, text, reviewer) {
    if (
      !reviewer ||
      reviewer === input.speaker ||
      !this.e.allowed(reviewer, input.chat)
    )
      throw Error("请指定一位有使用权限的其他成员审阅");
    if (!title || title.length > 80 || !text?.trim() || text.length > 5000)
      throw Error("请指定 80 字以内标题和 5000 字以内操作内容");
    const base = this.db.get("page", key(input.sid, "sop", title));
    const entry = {
      id: id(),
      sid: input.sid,
      title,
      text,
      author: input.speaker,
      reviewer,
      base: base?.version || 0,
      state: "open",
      created: now(),
    };
    const p = await this.e.ask(input, {
      kind: "sop",
      question: title,
      options: ["通过并发布", "退回修改"],
      reviewer,
      draft: entry.id,
      body: text,
      version: entry.base,
    });
    entry.panel = p.id;
    return this.db.put("proposal", entry.id, entry);
  }
  decide(panel, who, selection) {
    const draft = this.draft(panel.sid, panel.draft);
    if (
      draft.state !== "open" ||
      who !== draft.reviewer ||
      draft.panel !== panel.id ||
      who === draft.author
    )
      return false;
    const current = this.db.get("page", key(draft.sid, "sop", draft.title));
    let state = selection === 0 ? "published" : "declined";
    if (state === "published" && (current?.version || 0) !== draft.base)
      state = "stale";
    const at = now();
    if (state === "published") {
      // Join the same transaction as the card state, so publication and the decision cannot diverge.
      const saved = this.e.library.save(
        draft.sid,
        draft.author,
        draft.title,
        draft.text,
        "sop",
      );
      draft.page = saved.key;
      draft.version = saved.version;
    }
    Object.assign(draft, { state, decided: at });
    panel.result = state;
    panel.state = "done";
    panel.votes[who] = selection;
    this.db.put("proposal", draft.id, draft);
    this.db.log(draft.sid, "sop." + state, {
      id: draft.id,
      reviewer: who,
      author: draft.author,
    });
    return true;
  }
  async command(m, arg, reply) {
    const [first, title, ...body] = arg.split("|").map((s) => s.trim());
    const [cmd, ref] = first.split(/\s+/);
    if (!cmd || cmd === "list")
      return reply(
        this.db
          .list("proposal", m.sid, 40)
          .map(
            (x) =>
              x.id +
              " · " +
              x.title +
              " · " +
              {
                open: "待审阅",
                published: "已发布",
                declined: "已退回",
                stale: "需重新审阅",
              }[x.state],
          )
          .join("\n") || "暂无手册审阅",
      );
    if (cmd === "get") {
      const draft = this.draft(m.sid, ref);
      return reply(draft.title + "\n\n" + draft.text);
    }
    if (cmd === "submit") {
      await this.submit(m, title, body.join("|"), m.people?.[0] || ref);
      return true;
    }
    throw Error("发送 /sop submit @审阅人 | 手册标题 | 操作内容");
  }
}
