import { clean, clip } from "./store.js";
import { terms } from "./search-index.js";

const validName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const filler = new Set(
  "代码 仓库 源码 项目 文档 知识 知识库 函数 方法 哪个 哪里 多少 对应 具体 实现 查找 里面 查看 根据 相关 文件 位置 内容 这里 帮忙 这个 介绍 分析 解释 下在 如何 规则 我想 告诉 说明 现在 问题 时候 功能 是多少 是什么 为什么 有没有 the how what where from this with function const return".split(
    " ",
  ),
);
function tokens(text, query = false) {
  const expanded = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  return [
    ...new Set([
      ...terms(text, true),
      ...terms(expanded, true),
      ...(text.match(/[a-z_][\w]{2,70}/gi) || []).map((s) => s.toLowerCase()),
    ]),
  ].filter(
    (t) => t.length >= 2 && !filler.has(t) && !(/^\d+$/.test(t) && query),
  );
}
function* blocks(text) {
  const lines = text.split("\n");
  for (let i = 0; i < lines.length;) {
    let j = i,
      length = 0;
    do {
      length += lines[j++].length + 1;
    } while (j < lines.length && j < i + 24 && length + lines[j].length < 1050);
    yield { line: i + 1, text: lines.slice(i, j).join("\n") };
    if (j === lines.length) break;
    i = Math.max(i + 1, j - 3);
  }
}
export class Projects {
  constructor(db) {
    this.db = db;
    db.db.exec(`
    CREATE TABLE IF NOT EXISTS project_files(project TEXT, path TEXT, content TEXT NOT NULL, PRIMARY KEY(project,path));
    CREATE TABLE IF NOT EXISTS project_hits(project TEXT, term TEXT, path TEXT, line INTEGER, weight INTEGER,
      PRIMARY KEY(project,term,path,line)) WITHOUT ROWID;
    `);
  }
  list(sid) {
    return this.db
      .list("project", null, -1)
      .filter((p) =>
        p.scopes.some(
          (s) =>
            s === sid ||
            (s.endsWith("/*") && s.slice(0, -2) === sid.split("/")[0]),
        ),
      )
      .map(({ name, commit, count, description }) => ({
        name,
        commit,
        count,
        description,
      }));
  }
  remove(name) {
    const { db } = this;
    db.transaction(() => this.drop(name));
  }
  drop(name) {
    this.db.run("DELETE FROM project_hits WHERE project=?", name);
    this.db.run("DELETE FROM project_files WHERE project=?", name);
    this.db.delete("project", name);
  }
  install({ name, description = "", commit, scopes, files }) {
    if (
      !validName.test(name) ||
      !/^[\da-f]{40,64}$/.test(commit) ||
      !files.size
    )
      throw Error("检查项目名、提交和可读文件");
    if (
      !scopes?.length ||
      scopes.some(
        (s) =>
          !s ||
          s === "*" ||
          !this.db.get("session", s.replace(/\/\*$/, "")) ||
          (s.endsWith("/*") && this.db.get("session", s.slice(0, -2)).dm),
      )
    )
      throw Error("请指定已有会话，只有群可连同话题一起授权");
    const db = this.db;
    const meta = {
      name,
      commit,
      count: files.size,
      scopes: [...new Set(scopes)],
      description: clean(description, 250),
    };
    db.transaction(() => {
      this.drop(name);
      const add = db.db.prepare("INSERT INTO project_hits VALUES (?,?,?,?,?)");
      for (const [path, text] of files) {
        db.run("INSERT INTO project_files VALUES (?,?,?)", name, path, text);
        const title = tokens(path);
        for (const block of blocks(text)) {
          const keys = new Set([...title, ...tokens(block.text)]);
          for (const term of keys)
            add.run(name, term, path, block.line, title.includes(term) ? 3 : 1);
        }
      }
      db.put("project", name, meta);
    });
    return { name, commit, count: files.size, scopes: meta.scopes.length };
  }
  read(sid, name, path, line = 1, count = 30) {
    const project = this.list(sid).find((p) => p.name === name);
    const row =
      project &&
      this.db.first(
        "SELECT content FROM project_files WHERE project=? AND path=?",
        name,
        path,
      );
    if (!row) throw Error("当前会话没有该文件的读取权限或路径不存在");
    const lines = row.content.split("\n");
    if (!Number.isSafeInteger(line) || line < 1 || line > lines.length)
      throw Error("无效行号");
    const end = Math.min(line - 1 + Math.min(count, 80), lines.length);
    const excerpt = clip(lines.slice(line - 1, end).join("\n"), 8000);
    return { project: name, commit: project.commit, path, line, excerpt };
  }
  search(sid, raw, name, limit = 5) {
    const query = raw.slice(0, 500);
    const visible = this.list(sid);
    const named = visible.filter((p) =>
      query.toLowerCase().includes(p.name.toLowerCase()),
    );
    const sources = name
      ? visible.filter((p) => p.name === name)
      : named.length
        ? named
        : visible;
    const hits = [];
    for (const project of sources) {
      const keys = tokens(query.replaceAll(project.name, " "), true).slice(
        0,
        50,
      );
      if (!keys.length) continue;
      const rows = this.db.rows(
        `SELECT path,line,SUM(weight*min(length(term),12)) score, count(*) matches
       FROM project_hits WHERE project=? AND term IN (SELECT value FROM json_each(?))
       GROUP BY path,line ORDER BY score DESC, line, path LIMIT 32`,
        project.name,
        JSON.stringify(keys),
      );
      for (const row of rows) {
        const entry = this.read(sid, project.name, row.path, row.line, 24);
        const path = row.path.toLowerCase();
        const lower = entry.excerpt.toLowerCase();
        const exact =
          query.toLowerCase().includes(path) ||
          query.toLowerCase().includes(path.split("/").at(-1));
        const strong = keys.some(
          (k) => k.length >= 3 && (lower.includes(k) || path.includes(k)),
        );
        const declarations = keys.filter(
          (k) =>
            /^[a-z_]\w+$/i.test(k) &&
            new RegExp(
              "\\b(?:function|const|class|def|let|var|fn|type|func)\\s+" +
                k +
                "\\b",
              "i",
            ).test(entry.excerpt),
        ).length;
        const command = query.match(/(?:^|[\s，。])\/[a-z][\w-]*/i)?.[0].trim();
        const offset =
          command && /\.mdx?$/.test(path)
            ? entry.excerpt.split("\n").findIndex((s) =>
                s
                  .trim()
                  .replace(/^[-*] /, "")
                  .startsWith("`" + command + "`"),
              )
            : -1;
        if (offset >= 0) {
          entry.excerpt = entry.excerpt.split("\n")[offset];
          entry.line += offset;
        }
        const symbols = keys.filter(
          (k) =>
            /^[a-z_]\w{2,}$/i.test(k) &&
            !["js", "ts", "md", "src", "docs", "json"].includes(k),
        );
        let precision = 0;
        if (symbols.length && offset < 0 && !/\.mdx?$/.test(path)) {
          const lines = entry.excerpt.split("\n");
          const ranked = lines
            .map((line, index) => {
              const names = symbols.filter((k) =>
                new RegExp("\\b" + k + "\\b", "i").test(line),
              );
              const weight =
                names.reduce(
                  (n, k) => n + (k.includes("_") ? 50 : k.length),
                  0,
                ) +
                (names.length > 1 ? 40 : 0) +
                (names.some((k) =>
                  new RegExp(
                    "\\b(?:function|const|class|def|let|var|fn|type|func)\\s+" +
                      k +
                      "\\b",
                    "i",
                  ).test(line),
                )
                  ? 60
                  : 0);
              return { index, weight };
            })
            .sort((a, b) => b.weight - a.weight);
          precision = ranked[0]?.weight || 0;
          if (precision >= 30) {
            const start = Math.max(0, ranked[0].index - 1);
            entry.line += start;
            entry.excerpt = lines.slice(start, start + 9).join("\n");
          }
        }
        const score =
          precision +
          (offset >= 0 ? 160 : 0) +
          row.score +
          (exact ? 48 : 0) +
          (strong ? 8 : 0) +
          declarations * 30;
        hits.push({
          ...entry,
          excerpt: clip(entry.excerpt, 1100),
          score,
          strong: strong || exact || row.matches >= 2,
        });
      }
    }
    const picked = [];
    for (const h of hits.sort((a, b) => b.score - a.score)) {
      if (
        picked.some(
          (x) =>
            x.path === h.path &&
            x.project === h.project &&
            Math.abs(x.line - h.line) < 24,
        )
      )
        continue;
      picked.push(h);
      if (picked.length >= limit) break;
    }
    return picked;
  }
}
export function location(row) {
  return row.project
    ? row.project +
        "@" +
        row.commit.slice(0, 8) +
        " " +
        row.path +
        "#L" +
        row.line
    : row.title + " v" + row.version + " 第" + row.line + "行";
}
export function projectCommand(projects, sid, arg) {
  const [op, name, path, line] = arg.split(/\s+/);
  if (!op || op === "list")
    return (
      projects
        .list(sid)
        .map(
          (p) =>
            p.name +
            "@" +
            p.commit.slice(0, 8) +
            " · " +
            p.count +
            " 份文件 " +
            p.description,
        )
        .join("\n") || "当前会话尚未授权项目，请由主机管理员导入。"
    );
  if (op === "read" && name && path) {
    const row = projects.read(sid, name, path, line ? Number(line) : 1);
    return location(row) + "\n" + row.excerpt;
  }
  if (op === "search" && name)
    return (
      projects
        .search(sid, arg.slice(7).trim())
        .map((r) => location(r) + "\n" + clip(r.excerpt, 360))
        .join("\n\n") || "当前会话的授权项目中没有匹配结果"
    );
  throw Error(
    "使用 /project list、/project search 关键词 或 /project read 项目 路径 [起始行]",
  );
}
