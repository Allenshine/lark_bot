import { clip } from "./store.js";
import { location, projectSelectors } from "./projects.js";

const asksCode =
  /源码|代码库|仓库|代码中|代码里|函数|实现位置|\b(?:repo|source code)\b/i;
const asksNotes = /资料|知识库|手册|笔记|指引|文档/;
const relative =
  /^(?:那|这个|这些|它|该|再|接着|刚才|上面|这里|还有|具体|为什么|然后|前面|同样|继续|what about|and )/i;

function previousQuestion(engine, run) {
  if (run.fresh) return "";
  let recent = "";
  for (const line of engine.db
    .get("history", run.sid, [])
    .slice(-20)
    .reverse()) {
    if (line.role !== "user") continue;
    try {
      const item = JSON.parse(line.content);
      if (
        item.source === "chat" &&
        item.speaker === run.speaker &&
        item.request
      ) {
        const q = clip(item.request, 180);
        if (!recent) recent = q;
        if (q.includes("@")) return q;
        if (!relative.test(q)) break;
      }
    } catch {}
  }
  return recent;
}
function projectResults(engine, run, text, selector) {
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
  const rows = engine.projects.search(run.sid, query, selector, 6);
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
  const requested = projectSelectors(inquiry, projects);
  const before =
    relative.test(inquiry) && inquiry.length <= 60
      ? previousQuestion(engine, run)
      : "";
  const inherited =
    before &&
    !requested.length &&
    !projects.some((p) => inquiry.includes(p.name))
      ? projectSelectors(before, projects)
      : [];
  const selected = requested.length ? requested : inherited;
  if (selected.some((ref) => !engine.projects.resolve(sid, ref)))
    return {
      versionIssue:
        "当前会话无法确定该项目版本，请使用 /project history 项目名 查看已授权的版本。",
      references: [],
    };
  if (selected.length > 4)
    return { versionIssue: "一次最多对比四个项目版本。", references: [] };
  const find = (q) => {
    if (!selected.length)
      return [engine.library.search(sid, q, 3), projectResults(engine, run, q)];
    const groups = selected.map((selector) =>
      projectResults(engine, run, q, selector).map((row) => ({
        ...row,
        selector,
      })),
    );
    if (groups.some((group) => !group.length)) return [[], []];
    return [
      [],
      [0, 1, 2].flatMap((i) => groups.map((group) => group[i]).filter(Boolean)),
    ];
  };
  let [knowledge, code] = find([...inherited, inquiry].join(" "));
  if (
    relative.test(inquiry) &&
    inquiry.length <= 60 &&
    !code.length &&
    !knowledge.length
  ) {
    if (before) {
      const priorText = projectSelectors(before, projects).reduce(
        (s, key) => s.replaceAll(key, " "),
        before,
      );
      [knowledge, code] = find([...inherited, inquiry, priorText].join(" "));
    }
  }
  if (selected.length && !code.length)
    return {
      versionIssue:
        "所选项目版本中没有匹配到原文，请使用 /project search 项目@版本 关键词 重新检索。",
      references: [],
    };
  const primary = asksCode.test(inquiry) ? code : knowledge;
  const secondary = primary === code ? knowledge : code;
  const hits = [...primary, ...secondary].slice(0, 4);
  const references = hits.map((h) => ({
    source: location(h),
    key: h.key,
    excerpt: h.excerpt,
  }));
  return {
    versions: selected.length ? selected : undefined,
    priorQuestion: selected.length && before ? before : undefined,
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
