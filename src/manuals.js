import { manualPassage } from "./manual-passage.js";
import { parse } from "yaml";
import { clean, clip, hash } from "./store.js";
import { location } from "./projects.js";
import { terms } from "./search-index.js";

const digest = (...args) => hash(JSON.stringify(args));
const label = (s, n = 160) =>
  clean(
    String(s)
      .replace(/[\s<>\u0000-\u001f]+/g, " ")
      .trim(),
    n,
  );
const parsed = new Map();
function metadata(text) {
  const header =
    /^\uFEFF?---[ \t]*\r?\n([\s\S]{0,8192}?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(
      text,
    );
  if (!header) return {};
  const key = hash(header[1]);
  if (parsed.has(key)) return parsed.get(key);
  let result = {};
  try {
    const data = parse(header[1], {
      schema: "failsafe",
      maxAliasCount: 0,
      logLevel: "error",
    });
    for (const k of ["name", "description"])
      if (typeof data?.[k] === "string")
        result[k] = label(data[k], k === "name" ? 80 : 160);
  } catch {
    /* Malformed front matter stays plain text. */
  }
  if (parsed.size >= 512) parsed.delete(parsed.keys().next().value);
  parsed.set(key, result);
  return result;
}
export function manuals(e, sid) {
  const rows = [];
  function add(ref, head, fallback, length) {
    const info = metadata(head);
    const name = info.name || label(fallback, 80);
    const original =
      info.description ||
      (!head.startsWith("---")
        ? label(head.split("\n", 1)[0].replace(/^#+\s*/, ""))
        : "");
    const id = digest(
      ref.project ? "project" : "page",
      ref.project || ref.key,
      ref.path || "",
    ).slice(0, 12);
    const fingerprint = digest(name, original);
    const edit = e.db.get("manualSummary", digest(sid, id));
    const description =
      edit?.fingerprint === fingerprint ? edit.text : original;
    rows.push({
      ref,
      length,
      fingerprint,
      summary: { id, name, description, source: label(location(ref), 220) },
    });
  }
  for (const p of e.projects.list(sid)) {
    const project = e.projects.resolve(sid, p.name);
    if (!project) continue;
    for (const { path, head } of e.db.rows(
      "SELECT path,substr(content,1,8300) head FROM project_files WHERE project=? AND (path='SKILL.md' OR path GLOB '*/SKILL.md') ORDER BY path",
      project.key,
    )) {
      if (path.split("/").some((x) => x.startsWith("."))) continue;
      add(
        {
          project: p.name,
          commit: p.commit,
          stale: project.stale,
          path,
          line: 1,
        },
        head,
        path.split("/").at(-2) || p.name,
      );
    }
  }
  const local = e.db
    .rows(
      "SELECT body FROM objects WHERE category='page' AND scope IN (?,'*') AND (json_extract(body,'$.kind')='skill' OR json_type(body,'$.sections')='array') ORDER BY key",
      sid,
    )
    .map((r) => JSON.parse(r.body));
  for (const page of [...local, ...e.library.pinned(sid)]) {
    const parts =
      page.sections || (page.kind === "skill" ? [{ start: 1 }] : []);
    if (!parts.length) continue;
    const lines = page.text.split("\n");
    for (const { path, start, length = lines.length } of parts) {
      if (path?.split("/").some((x) => x.startsWith("."))) continue;
      add(
        {
          key: page.key,
          version: page.version,
          title: page.name,
          path,
          line: start,
        },
        lines
          .slice(start - 1, start - 1 + length)
          .join("\n")
          .slice(0, 8300),
        path?.split("/").at(-2) || page.name,
        length,
      );
    }
  }
  return rows;
}

function find(e, sid, id) {
  const row = manuals(e, sid).find((x) => x.summary.id === id);
  if (!row) throw Error("本会话没有这份手册，请用 /skill 查看目录");
  return row;
}
function excerpt(e, sid, { ref, length }, line) {
  if (!Number.isSafeInteger(line) || line < 1 || line > length)
    throw Error("无效行号");
  if (ref.project)
    return e.projects.read(
      sid,
      ref.project + "@" + ref.commit,
      ref.path,
      line,
      40,
    );
  const page = e.library.read(sid, ref.key, ref.version);
  const first = ref.line + line - 2;
  return {
    ...ref,
    line: first + 1,
    excerpt: clip(
      page.text
        .split("\n")
        .slice(first, Math.min(first + 40, ref.line - 1 + length))
        .join("\n"),
      8000,
    ),
  };
}
export function readManual(e, sid, id, line = 1) {
  const row = excerpt(e, sid, find(e, sid, id), line);
  return { source: location(row), excerpt: row.excerpt };
}
export function directory(rows, query = "", page = 1) {
  const q = query.trim().toLowerCase();
  const matches = rows
    .map((x) => x.summary)
    .filter((x) =>
      [x.name, x.source, x.description, x.id].some((s) =>
        s.toLowerCase().includes(q),
      ),
    );
  const start = (page - 1) * 12;
  if (
    !Number.isSafeInteger(start) ||
    start < 0 ||
    start >= Math.max(matches.length, 1)
  )
    throw Error("无效目录页码");
  return {
    total: matches.length,
    items: matches.slice(start, start + 12),
    next: start + 12 < matches.length ? page + 1 : undefined,
  };
}
export function menu(rows, query = "", page = 1) {
  const { items, total, next } = directory(rows, query, page);
  if (!total) return "当前会话没有匹配的操作手册。";
  return [
    "操作手册 · " + total + " 份 · /skill read 编号 [起始行]",
    ...items.map(
      (x) =>
        x.name +
        " · " +
        x.id +
        "\n" +
        (x.description ? x.description + "\n" : "") +
        x.source,
    ),
    ...(next ? ["下一页 /skill list " + next + " " + query] : []),
  ].join("\n\n");
}
export function describe(e, sid, id, text) {
  const row = find(e, sid, id);
  const key = digest(sid, id);
  if (text === undefined) e.db.delete("manualSummary", key);
  else {
    const value = label(text);
    if (!value || text.length > 160) throw Error("摘要需为 1 至 160 字");
    e.db.put(
      "manualSummary",
      key,
      { fingerprint: row.fingerprint, text: value },
      sid,
    );
  }
  return (
    (text === undefined ? "已恢复原摘要 · " : "已更新本会话摘要 · ") +
    row.summary.name
  );
}
export function relatedManual(e, sid, rows, query) {
  const q = query.toLowerCase();
  const keys = terms(q, true).filter(
    (x) => x.length >= 2 && !["手册", "操作", "技能"].includes(x),
  );
  const score = ({ summary: { name, description } }) => {
    if (
      name.length >= 2 &&
      (/^[a-z0-9_]+$/i.test(name)
        ? new RegExp("\\b" + name + "\\b", "i").test(q)
        : q.includes(name.toLowerCase()))
    )
      return 1000;
    const text = (name + " " + description).toLowerCase();
    return keys.reduce(
      (n, k) => n + (text.includes(k) ? Math.min(k.length, 6) : 0),
      0,
    );
  };
  const ranked = rows
    .map((row) => ({ row, n: score(row) }))
    .filter((x) => x.n >= 6)
    .sort((a, b) => b.n - a.n);
  if (!ranked.length || ranked[0].n === ranked[1]?.n) return;
  const { row, n } = ranked[0];
  if (n === 1000 && !/比较|分别|对比|总结|概述|全文|所有/.test(query)) {
    const { ref, length } = row;
    const lines = ref.project
      ? e.projects
          .file(sid, ref.project + "@" + ref.commit, ref.path)
          .content.split("\n")
      : e.library
          .read(sid, ref.key, ref.version)
          .text.split("\n")
          .slice(ref.line - 1, ref.line - 1 + length);
    const hit = manualPassage(lines, query, row.summary.name);
    if (hit)
      return {
        ...ref,
        line: ref.line + hit.line - 1,
        excerpt: clip(
          lines.slice(hit.line - 1, hit.line - 1 + hit.count).join("\n"),
          1800,
        ),
        manualPurpose: row.summary.name,
        focused: true,
      };
  }
  return {
    ...excerpt(e, sid, row, 1),
    manualPurpose: row.summary.description || row.summary.name,
  };
}
