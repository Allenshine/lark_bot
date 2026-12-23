import { clip } from "./store.js";
const common = new Set([
  "一下",
  "帮我",
  "我们",
  "怎么",
  "什么",
  "需要",
  "如何",
  "这个",
  "请问",
  "可以",
  "一个",
  "应该",
  "的",
  "了",
  "吗",
  "是",
  "和",
  "在",
  "有",
  "我",
]);
export function terms(text, lookup = false) {
  const out = new Set();
  function add(term) {
    if (!common.has(term) && term.length < 100) out.add(term);
  }
  for (const match of text
    .normalize("NFKC")
    .toLowerCase()
    .matchAll(/[\p{Script=Han}]+|[\p{L}\p{N}]+/gu)) {
    const token = match[0];
    if (!/\p{Script=Han}/u.test(token)) {
      add(token);
      continue;
    }
    const chars = Array.from(token);
    for (let i = 0; i < chars.length; i++) {
      if (!lookup || chars.length === 1) add(chars[i]);
      if (i + 1 < chars.length) add(chars[i] + chars[i + 1]);
      if (i + 2 < chars.length) add(chars[i] + chars[i + 1] + chars[i + 2]);
    }
  }
  return [...out];
}

export function* passages(text) {
  let line = 1,
    heading = "",
    buffer = "",
    origin = 1,
    fence = false;
  function piece() {
    return { line: origin, heading, text: buffer.trim() };
  }
  for (const part of text.split(/\r?\n/u)) {
    const title = !fence && /^#{1,6}\s+(.+)/.exec(part);
    if (/^\s*(?:~~~|```)/.test(part)) fence = !fence;
    if (
      buffer &&
      (title ||
        buffer.length + part.length > 980 ||
        (!part.trim() && buffer.length > 540))
    ) {
      if (buffer.trim()) yield piece();
      buffer = "";
    }
    if (title) heading = clip(title[1], 130);
    if (!buffer) origin = line;
    let tail = part;
    while (tail.length > 1100) {
      const end = /[\uD800-\uDBFF]/.test(tail[1099]) ? 1099 : 1100;
      const head = tail.slice(0, end);
      if (head.trim()) yield { line, heading, text: head };
      tail = tail.slice(end - 96);
    }
    buffer += tail + "\n";
    line++;
  }
  if (buffer.trim()) yield piece();
}
function candidate(page, block, query, words, bm25 = 0) {
  const title = page.name.toLowerCase();
  const heading = block.heading.toLowerCase();
  const content = block.text.toLowerCase();
  const phrase = query.toLowerCase();
  let score = -bm25;
  if (title === phrase) score += 80;
  if (title.includes(phrase)) score += 30;
  if (heading.includes(phrase)) score += 20;
  if (content.includes(phrase)) score += 20;
  let found = 0;
  const available = new Set(terms(title + " " + heading + " " + content));
  for (const token of words) {
    if (!available.has(token)) continue;
    found++;
    if (title.includes(token)) score += 4;
    if (heading.includes(token)) score += 2;
    score += 1 + Math.min(1, token.length / 4);
  }
  if (!found) return null;
  return {
    key: page.key,
    title: page.name,
    kind: page.kind,
    version: page.version,
    line: block.line,
    heading: block.heading,
    excerpt: block.text,
    score: Math.round(score * 100) / 100,
  };
}
export function searchSnapshots(pages, query) {
  const words = terms(query.slice(0, 320), true).slice(0, 60);
  if (!words.length) return [];
  return pages
    .map((page) => {
      let best = null;
      for (const block of passages(page.text)) {
        const hit = candidate(page, block, query, words);
        if (hit && (!best || hit.score > best.score)) best = hit;
      }
      return best;
    })
    .filter(Boolean);
}
export class SearchIndex {
  constructor(db) {
    this.db = db;
    this.fast = !!db.first(
      "select sqlite_compileoption_used('ENABLE_FTS5') enabled",
    ).enabled;
    if (!this.fast) return;
    db.db.exec(`
   CREATE VIRTUAL TABLE IF NOT EXISTS passages USING fts5(
     title, headingTerms, words, page UNINDEXED, version UNINDEXED, scope UNINDEXED,
     section UNINDEXED, initial UNINDEXED, excerpt UNINDEXED
   );
   CREATE TRIGGER IF NOT EXISTS discard_removed AFTER DELETE ON objects
   WHEN OLD.category='page'
   BEGIN DELETE FROM passages WHERE page=OLD.key; END;
  `);
    const missing =
      db.rows(`SELECT body FROM objects p WHERE category='page' AND NOT EXISTS (
    SELECT 1 FROM passages f WHERE f.page=p.key AND f.version=json_extract(p.body,'$.version')
  )`);
    if (missing.length)
      db.transaction(() => {
        for (const row of missing) this.replace(JSON.parse(row.body));
      });
  }
  replace(page) {
    if (!this.fast) return;
    this.db.run("DELETE FROM passages WHERE page=?", page.key);
    const heading = terms(page.name).join(" ");
    const insert = this.db.db.prepare(
      "INSERT INTO passages VALUES (?,?,?,?,?,?,?,?,?)",
    );
    for (const piece of passages(page.text)) {
      insert.run(
        heading,
        terms(piece.heading).join(" "),
        terms(piece.text).join(" "),
        page.key,
        page.version,
        page.sid,
        piece.heading,
        piece.line,
        piece.text,
      );
    }
  }
  query(sid, raw, count = 6) {
    const query = String(raw).trim().slice(0, 320);
    const words = terms(query, true).slice(0, 60);
    if (!words.length || !sid) return [];
    const winners = new Map();
    const collect = (page, block, rank) => {
      const item = candidate(page, block, query, words, rank);
      if (!item) return;
      if (!winners.has(item.key) || winners.get(item.key).score < item.score)
        winners.set(item.key, item);
    };
    if (this.fast) {
      const match = words.map((t) => '"' + t + '"').join(" OR ");
      const rows = this.db.rows(
        `SELECT f.page,f.version,f.section heading,f.initial line,f.excerpt text,
     json_extract(p.body,'$.name') title,json_extract(p.body,'$.kind') kind,bm25(passages,5,2,1) weight
     FROM passages f JOIN objects p ON p.category='page' AND p.key=f.page AND p.scope=f.scope
     WHERE passages MATCH ? AND f.scope IN (?,'*') AND f.version=json_extract(p.body,'$.version')
     ORDER BY weight LIMIT 240`,
        match,
        sid,
      );
      for (const row of rows)
        collect(
          {
            key: row.page,
            version: row.version,
            kind: row.kind,
            name: row.title,
          },
          row,
          row.weight,
        );
    } else {
      for (const scope of new Set([sid, "*"]))
        for (const page of this.db.list("page", scope, -1)) {
          for (const block of passages(page.text)) collect(page, block, 0);
        }
    }
    return [...winners.values()]
      .sort((a, b) => b.score - a.score || a.key.localeCompare(b.key))
      .slice(0, Math.min(30, Math.max(1, count)));
  }
}
