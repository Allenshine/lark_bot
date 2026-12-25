import { clip } from "./store.js";
import { location } from "./projects.js";

const asksCode =
  /源码|代码库|仓库|代码中|代码里|函数|实现位置|\b(?:repo|source code)\b/i;
const asksNotes = /资料|知识库|手册|笔记|指引|文档/;
const relative =
  /^(?:那|这个|这些|它|该|再|接着|刚才|上面|这里|还有|具体|为什么|然后|前面|同样|继续|what about|and )/i;

function previousQuestion(engine, run) {
  if (run.fresh) return "";
  for (const line of engine.db
    .get("history", run.sid, [])
    .slice(-8)
    .reverse()) {
    if (line.role !== "user") continue;
    try {
      const item = JSON.parse(line.content);
      if (
        item.source === "chat" &&
        item.speaker === run.speaker &&
        item.request
      )
        return clip(item.request, 180);
    } catch {}
  }
  return "";
}
function projectResults(engine, run, text) {
  const list = engine.projects.list(run.sid);
  if (!list.length) return [];
  const query = text.trim();
  if (
    /^(?:你好|您好|hi|hello|你是谁|你会|你能做|你有哪些功能)/i.test(query) &&
    !asksCode.test(query) &&
    !asksNotes.test(query)
  )
    return [];
  if (!query || /^[\d\s+?？加减乘除是多少.]+$/.test(query)) return [];
  const explicit =
    asksCode.test(query) ||
    list.some((x) => query.toLowerCase().includes(x.name.toLowerCase()));
  const rows = engine.projects.search(run.sid, query, undefined, 6);
  const best = rows[0]?.score || 0;
  return rows
    .filter(
      (r) =>
        (r.strong || explicit) && r.score >= best * (best > 100 ? 0.78 : 0.52),
    )
    .slice(0, 3);
}
export function retrieve(engine, run, text) {
  if (run.review || run.story) return {};
  const { sid } = run;
  const projects = engine.projects.list(sid);
  const index = engine.library.directory(sid);
  const inquiry = text.trim().slice(0, 500);
  const find = (q) => [
    engine.library.search(sid, q, 3),
    projectResults(engine, run, q),
  ];
  let [knowledge, code] = find(inquiry);
  if (
    relative.test(inquiry) &&
    inquiry.length <= 60 &&
    !code.length &&
    !knowledge.length
  ) {
    const before = previousQuestion(engine, run);
    if (before) [knowledge, code] = find(inquiry + " " + before);
  }
  const primary = asksCode.test(inquiry) ? code : knowledge;
  const secondary = primary === code ? knowledge : code;
  const hits = [...primary, ...secondary].slice(0, 4);
  const references = hits.map((h) => ({
    source: location(h),
    key: h.key,
    excerpt: h.excerpt,
  }));
  return {
    projects: projects.length ? projects : undefined,
    pages: index.length ? index : undefined,
    references,
    missing:
      !references.length && (asksCode.test(inquiry) || asksNotes.test(inquiry))
        ? "当前会话没有匹配到可读原文。不可假装已查阅。"
        : undefined,
  };
}
export function labelSources(answer, run) {
  if (
    !run.sources?.length ||
    !answer ||
    answer === "[silent]" ||
    answer.startsWith("<") ||
    run.state !== "done"
  )
    return answer;
  return (
    answer +
    "\n\n检索参考\n" +
    run.sources.map((x) => "· " + x.replace(/[<>!\r\n]/g, " ")).join("\n")
  );
}
export function modelContext(messages) {
  try {
    return JSON.parse(messages[0].content.split("\n").at(-1));
  } catch {
    return {};
  }
}
