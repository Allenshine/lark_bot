import { clean, clip, uid } from "./store.js";
import { changes, printChanges } from "./knowledge-history.js";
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
      .map(({ name, commit, count, description, versions, sync }) => ({
        name,
        commit,
        count,
        description,
        versions,
        sync,
      }));
  }
  remove(name) {
    const { db } = this;
    db.transaction(() => this.drop(name));
  }
  drop(name) {
    const previous = this.db.get("project", name);
    for (const key of [
      name,
      ...(previous?.versions || []).map((v) => name + "@" + v.commit),
    ]) {
      this.db.run("DELETE FROM project_hits WHERE project=?", key);
      this.db.run("DELETE FROM project_files WHERE project=?", key);
    }
    this.db.delete("project", name);
    this.db.delete("projectTracking", name);
  }
  install({
    name,
    description = "",
    commit,
    scopes,
    files,
    revisions,
    tracking,
    expected,
  }) {
    const snapshots = revisions ?? [{ commit, files, refs: [] }];
    if (
      !validName.test(name) ||
      !snapshots.length ||
      snapshots.some(
        (v) => !/^[\da-f]{40,64}$/.test(v.commit) || !v.files?.size,
      )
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
    const versions = snapshots.map((v) => ({
      commit: v.commit,
      count: v.files.size,
      refs: v.refs,
    }));
    const meta = {
      name,
      commit: versions[0].commit,
      count: versions[0].count,
      sync: tracking ? "tracked" : undefined,
      versions,
      scopes: [...new Set(scopes)],
      description: clean(description, 250),
    };
    // Build the keyword index before taking the shared database's writer lock.
    db.db.exec(
      "CREATE TEMP TABLE staged_terms AS SELECT * FROM project_hits WHERE 0",
    );
    try {
      db.db.exec("SAVEPOINT build_index");
      try {
        let terms = 0;
        const add = db.db.prepare(
          "INSERT INTO staged_terms VALUES (?,?,?,?,?)",
        );
        for (const revision of snapshots) {
          const key = name + "@" + revision.commit;
          for (const [path, text] of revision.files) {
            const title = tokens(path);
            for (const block of blocks(text)) {
              const keys = new Set([...title, ...tokens(block.text)]);
              terms += keys.size;
              if (terms > 1000000) throw Error("项目索引过大，请缩小范围");
              for (const term of keys)
                add.run(
                  key,
                  term,
                  path,
                  block.line,
                  title.includes(term) ? 3 : 1,
                );
            }
          }
        }
      } catch (error) {
        db.db.exec("ROLLBACK TO build_index");
        throw error;
      } finally {
        db.db.exec("RELEASE build_index");
      }
      db.transaction(() => {
        if (
          expected &&
          db.get("projectTracking", name)?.generation !== expected
        )
          throw Error("授权或项目版本已变更");
        this.drop(name);
        for (const revision of snapshots) {
          for (const [path, text] of revision.files)
            db.run(
              "INSERT INTO project_files VALUES (?,?,?)",
              name + "@" + revision.commit,
              path,
              text,
            );
        }
        db.run("INSERT INTO project_hits SELECT * FROM staged_terms");
        db.put("project", name, meta);
        if (tracking)
          db.put("projectTracking", name, {
            ...tracking,
            name,
            generation: uid(),
          });
      });
    } finally {
      db.db.exec("DROP TABLE temp.staged_terms");
    }
    return {
      name,
      commit: meta.commit,
      count: meta.count,
      scopes: meta.scopes.length,
    };
  }
  resolve(sid, selector) {
    const [name, ref, ...extra] = selector.split("@");
    const p = this.list(sid).find((x) => x.name === name);
    if (!p || extra.length || ref === "") return;
    const versions = p.versions ?? [
      { commit: p.commit, count: p.count, refs: [] },
    ];
    const choices =
      ref === undefined
        ? [versions[0]]
        : versions.filter(
            (v) =>
              v.refs.includes(ref) ||
              (/^[\da-f]{8,64}$/i.test(ref) &&
                v.commit.startsWith(ref.toLowerCase())),
          );
    if (choices.length !== 1) return;
    const { commit } = choices[0];
    return {
      name,
      commit,
      stale: p.sync === "stale",
      key: p.versions ? name + "@" + commit : name,
      versions,
    };
  }
  file(sid, selector, path) {
    const project = this.resolve(sid, selector);
    const row =
      project &&
      this.db.first(
        "SELECT content FROM project_files WHERE project=? AND path=?",
        project.key,
        path,
      );
    if (!row) throw Error("当前会话没有该版本或文件的读取权限，或路径不存在");
    return { ...project, content: row.content };
  }
  diff(sid, name, from, to, path) {
    const a = this.file(sid, name + "@" + from, path);
    const b = this.file(sid, name + "@" + to, path);
    return {
      from: a.commit.slice(0, 8),
      to: b.commit.slice(0, 8),
      ...changes(a.content, b.content),
    };
  }
  read(sid, name, path, line = 1, count = 30) {
    const row = this.file(sid, name, path);
    const lines = row.content.split("\n");
    if (!Number.isSafeInteger(line) || line < 1 || line > lines.length)
      throw Error("无效行号");
    const end = Math.min(line - 1 + Math.min(count, 80), lines.length);
    const excerpt = clip(lines.slice(line - 1, end).join("\n"), 8000);
    return {
      project: row.name,
      commit: row.commit,
      path,
      line,
      excerpt,
      ...(row.stale ? { stale: true } : {}),
    };
  }
  search(sid, raw, name, limit = 5) {
    const query = raw.slice(0, 500);
    const visible = this.list(sid);
    const named = projectNames(query, visible);
    const selectors = projectSelectors(query, visible);
    const targets = name
      ? [name]
      : selectors.length
        ? selectors
        : named.length
          ? named
          : visible.map((p) => p.name);
    const sources = targets.map((s) => this.resolve(sid, s)).filter(Boolean);
    const content = selectors.reduce((s, key) => s.replaceAll(key, " "), query);
    const symbols = new Set(named.map((name) => name.toLowerCase()));
    const searchText = content.replace(/[a-zA-Z0-9_.-]+/g, (word) =>
      symbols.has(word.toLowerCase()) ? " " : word,
    );
    const keys = tokens(searchText, true).slice(0, 50);
    const hits = [];
    for (const project of sources) {
      if (!keys.length) continue;
      const rows = this.db.rows(
        `SELECT path,line,SUM(weight*min(length(term),12)) score, count(*) matches
       FROM project_hits WHERE project=? AND term IN (SELECT value FROM json_each(?))
       GROUP BY path,line ORDER BY score DESC, line, path LIMIT 32`,
        project.key,
        JSON.stringify(keys),
      );
      for (const row of rows) {
        const entry = this.read(
          sid,
          project.name + "@" + project.commit,
          row.path,
          row.line,
          24,
        );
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
          (symbols.some(
            (s) =>
              s.includes("_") &&
              new RegExp("\\b" + s + "\\b", "i").test(entry.excerpt),
          )
            ? 100
            : 0) +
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
            x.commit === h.commit &&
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
export function projectNames(query, visible) {
  const words = new Set(
    (query.toLowerCase().match(/[a-z0-9_.-]+/g) || []).map((w) =>
      w.replace(/\.$/, ""),
    ),
  );
  const direct = visible.filter((p) => words.has(p.name.toLowerCase()));
  if (direct.length) return direct.map((p) => p.name);
  if (visible.length < 2) return [];
  // A shared word such as "配送" cannot choose between two business areas.
  const wanted = new Set(
    tokens(query, true).filter(
      (t) =>
        t.length >= 3 && !/^(?:项目|仓库|系统|服务|平台|代码|业务)的$/.test(t),
    ),
  );
  const owners = new Map();
  for (const p of visible) {
    for (const term of tokens(p.description || "", true)) {
      if (!wanted.has(term)) continue;
      owners.set(term, owners.has(term) ? null : p.name);
    }
  }
  return [...new Set([...wanted].map((t) => owners.get(t)).filter(Boolean))];
}
export function projectSelectors(query, visible) {
  const names = new Set(visible.map((p) => p.name));
  return [
    ...new Set(
      [
        ...query.matchAll(
          /(?<![a-zA-Z0-9_.-])([a-zA-Z0-9][\w.-]{0,63})@([\w./~-]+)/g,
        ),
      ]
        .filter(
          (m) =>
            names.has(m[1]) ||
            (!m[2].includes(".") &&
              /查|版本|分支|提交|源码|仓库|项目|代码|branch|repo|commit/i.test(
                query,
              )),
        )
        .map((m) => m[0].replace(/\.$/, "")),
    ),
  ];
}
export function location(row) {
  return row.project
    ? (row.selector ? row.selector + " · " : "") +
        row.project +
        "@" +
        row.commit.slice(0, 8) +
        " " +
        row.path +
        "#L" +
        row.line +
        (row.stale ? "（同步失败，使用上次快照）" : "")
    : row.title + " v" + row.version + " 第" + row.line + "行";
}
export function projectCommand(projects, sid, arg) {
  const [op, name, path, line, file] = arg.split(/\s+/);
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
            (p.sync === "stale"
              ? "同步失败，使用上次快照 · "
              : p.sync
                ? "跟随本地分支 · "
                : "") +
            p.description,
        )
        .join("\n") || "当前会话尚未授权项目，请由主机管理员导入。"
    );
  if (op === "history" && name) {
    const project = projects.resolve(sid, name);
    if (!project) throw Error("当前会话没有该项目或版本");
    return project.versions
      .map((v) =>
        [v.commit.slice(0, 12), v.refs.join(", "), v.count + " 份文件"]
          .filter(Boolean)
          .join(" · "),
      )
      .join("\n");
  }
  if (op === "diff" && file)
    return (
      file + "\n" + printChanges(projects.diff(sid, name, path, line, file), "")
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
    "使用 /project list、/project history 项目、/project diff 项目 旧版本 新版本 路径、/project search 关键词 或 /project read 项目 路径 [起始行]",
  );
}
