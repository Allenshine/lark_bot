import { clip, clean } from "./store.js";
import { terms } from "./search-index.js";
import { instructions } from "./conversation-settings.js";

function request(line) {
  if (line.role !== "user") return;
  try {
    const { source, request, speaker, sent, message } = JSON.parse(
      line.content,
    );
    if (source === "chat" && typeof request === "string" && request.trim()) {
      const text = clean(request, 8000);
      return {
        speaker,
        sent,
        message,
        text:
          text.length <= 1800
            ? text
            : text.slice(0, 850) + " … " + text.slice(-930),
      };
    }
  } catch {}
}
export function compact(db, sid, expired) {
  const before = db.get("recall", sid, []);
  const digest = [];
  for (const line of expired) {
    const row = request(line);
    if (row) {
      before.push(row);
      digest.push("成员 " + row.speaker + " " + clip(row.text, 220));
    } else if (line.role === "assistant")
      digest.push("助手 " + clean(line.content, 220));
  }
  db.put("recall", sid, before.slice(-96));
  if (digest.length) {
    const previous = db.get("summary", sid, "");
    db.put("summary", sid, (previous + "\n" + digest.join("\n")).slice(-4200));
  }
}
const general = new Set([
  "之前",
  "刚才",
  "以前",
  "说过",
  "提到",
  "我说",
  "还记",
  "记得",
  "上次",
  "前面",
  "当时",
  "可以",
  "那些",
  "这个",
  "到底",
  "请问",
  "告诉",
  "问题",
  "要求",
  "刚刚",
  "一下",
  "什么",
  "多少",
  "是什",
  "是什么",
  "的是",
  "有没",
  "有没有",
  "怎么",
  "哪里",
]);
export function asksOwnPast(query) {
  return (
    /我(?:之前|上次|刚才|刚刚|说过|提过|当时|曾经|原先|先前|以前)|(?:上次|刚才|之前|以前|当时)我/.test(
      query,
    ) &&
    /[?？]|哪里|什么|多少|怎么|谁|哪个|哪天|记得|回顾|回忆|复述|找出|找一下|查一下|吗/.test(
      query,
    ) &&
    !/其他人|别人|大家|我们|对比|别的成员/.test(query)
  );
}
export function recall(db, run, query) {
  if (run.fresh || run.review || run.story || run.source !== "chat") return;
  const keys = terms(query.slice(0, 300), true).filter(
    (x) => x.length >= 2 && !general.has(x),
  );
  const own = asksOwnPast(query);
  if (!keys.length && !own) return;
  const old = db.get("recall", run.sid, []);
  const recent = db.get("history", run.sid, []).map(request).filter(Boolean);
  const personal =
    own || /我(?:的|之前|上次|刚才|说|提|当时|定)|上次我|我曾|我让/.test(query);
  const aboutPast =
    personal || /此前|之前|上次|提到|原来|还记得|先前|讨论过|前面/.test(query);
  if (!old.length && !aboutPast) return;
  const candidates = [...old, ...recent].reverse().flatMap((row, i) => {
    if (personal && row.speaker !== run.speaker) return [];
    if (own && row.text.trim() === query.trim()) return [];
    const hay = row.text.toLowerCase();
    const score = keys
      .filter((k) => hay.includes(k))
      .reduce((sum, k) => sum + k.length, 0);
    if (
      score < (aboutPast ? 2 : 6) &&
      !(own && /我(?:刚才|刚刚|上次)说(?:了)?什么/.test(query))
    )
      return [];
    return [{ i, score, row }];
  });
  const matches = candidates
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, 3)
    .sort((a, b) => a.i - b.i)
    .map(({ row }) => ({
      who: row.speaker === run.speaker ? "当前提问者" : "其他成员",
      sent: row.sent,
      text: row.text,
    }));
  return matches.length ? matches : undefined;
}
export function describeSession(engine, m) {
  const { db } = engine;
  const guide = instructions(db, m.chat);
  const projects = engine.projects.list(m.sid);
  const topics = m.root ? "当前话题" : m.dm ? "当前私聊" : "当前群主流";
  const history = db.get("history", m.sid, []);
  const active = [...engine.runtime.running.values()].filter(
    (x) => x.run.sid === m.sid,
  );
  return [
    topics + " · " + (engine.admin(m.speaker) ? "管理员" : "普通成员"),
    "近期对话 " +
      history.length +
      " 条 · 早期发言索引 " +
      db.get("recall", m.sid, []).length +
      " 条",
    "知识条目 " +
      engine.library.list(m.sid).length +
      " 份 · 群指引 " +
      (guide ? guide.name + " v" + guide.version : "未绑定"),
    "可查项目 " +
      (projects.map((p) => p.name + "@" + p.commit.slice(0, 8)).join("、") ||
        "暂无"),
    "运行中 " +
      active.length +
      " 项（含独立计划 " +
      active.filter((x) => x.run.fresh).length +
      " 项）",
    "用 /project list 和 /wiki 查看资料。/clear 清除当前对话记忆，保留资料和周期计划。",
  ].join("\n");
}
