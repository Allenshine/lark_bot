import { manuals, readManual, menu, describe } from "./manuals.js";
import { describeSession } from "./recall.js";
import { grantCommand, forgetOwner } from "./knowledge-grants.js";
import { projectCommand } from "./projects.js";
import { prepareDispatch } from "./dispatch.js";
import { readPortion } from "./file-text.js";
import { account } from "./account.js";
import { subscribe, replay, watchEvent, jobState } from "./subscriptions.js";
import { resource } from "./resources.js";
import { outgoing } from "./outgoing.js";
import { tokenCount } from "./token-count.js";
import { manageRoutine } from "./routines.js";
import {
  configureInstructions,
  sessionSettings,
} from "./conversation-settings.js";
import { choices, feedbackTotals } from "./feedback.js";
import { revisions, compare, printChanges } from "./knowledge-history.js";
import { issue, invalidate } from "./console-access.js";
import { reviewFlow } from "./review-flow.js";
import { rollup, statsText, chart } from "./insights.js";
import {
  sponsorOf,
  chooseDefault,
  chooseTeamModel,
  preference,
  pick,
  selection,
  setPreference,
} from "./plans.js";
import { clip, now, address } from "./store.js";
import { requirements, reviseSeats, pollConfig, marks } from "./decisions.js";
import { note } from "./cards.js";
import { formatTime, wake } from "./jobs.js";

const groups = [
  [
    "对话",
    "/context 查看会话范围 · /trace 最近记录 · /feedback 评价 · /clear 清空上下文 · /stop 中止 · /retry 重试 · /debug 诊断 · /summary 总结 · /name 会话名",
  ],
  [
    "模型",
    "/model 模型和思考强度 · /usage 用量 · /stats 统计 · /chart 图表 · /agentplan 个人额度 · /sponsor 群组赞助",
  ],
  [
    "协作",
    "/ack @成员 确认内容 · /poll 问题 | 选项一 | 选项二 · /ask 选择后继续 · /quiet on|off",
  ],
  [
    "后台",
    "/sleep 5m 消息 · /routine 0 9 * * 1-5 提示 · /event 关键词 | 提示 · /parallel 并行分析 · /tasks 进度 · /jobs 查看 · /cancel 编号",
  ],
  [
    "资料",
    "/project 项目资料 · /remember 标题 | 内容 · /search 关键词 · /wiki · /files · /skill · /history · /story 需求澄清 · /sop 手册审阅 · /source 外部资料",
  ],
  [
    "管理",
    "/session · /prompt · /listen · /state · /tokens · /image · /reply · /edit · /send-card · /reflux · /gateway · /admin · /ops · /keep · /fork · /chat · /send · /wake · /subscribe · /hook · /watch · /doc · /review · /browser · /db · /sql",
  ],
];
const usage = {
  "/admin": "/admin list | add 用户ID | remove 用户ID",
  "/routine": "/routine [fresh] 分 时 日 月 星期 提示词",
  "/doc": "/doc read|import|watch 文档ID，或 /doc publish 笔记编号",
  "/watch": "/watch 30s | 查询命令 | 变更后要做的事",
  "/review":
    "/review [watch] owner/repo#编号 · /review list | show 编号 | more 编号",
  "/subscribe": "/subscribe 来源群ID | 关键词 | 提示词",
  "/hook": "/hook 通道名 | 提示词",
  "/db": "/db list | get 键 | put 键 内容 | delete 键",
};
function requireText(text, hint) {
  if (!text?.trim()) throw Error(hint || "缺少参数");
  return text;
}
function members(text, m) {
  const found = text.match(/\bou_[a-zA-Z0-9_]+\b/g) || [];
  return [...new Set([...m.people, ...found])].slice(0, 16);
}
function split(s) {
  return s.split("|").map((v) => v.trim());
}
export async function command(e, m, s) {
  const { config, db, delivery: d, jobs, library } = e;
  const { sid, chat, speaker } = m;
  const [head, ...words] = m.text.split(/\s+/);
  const cmd = head.toLowerCase();
  const arg = m.text.slice(head.length).trim();
  const [a, b, ...rest] = words;
  const [left, right, last] = split(arg);
  const isAdmin = e.admin(speaker);
  function admin() {
    if (!isAdmin) throw Error("需要管理员权限");
  }
  function personal() {
    admin();
    if (!m.dm) throw Error("此操作限管理员私聊");
  }
  const reply = async (text) => {
    await d.text(m, text, m.key);
    return true;
  };
  const show = async (title, text) => {
    await d.send(m, "interactive", note(title, text), m.key);
    return true;
  };
  const job = async (j) =>
    reply(
      "已安排 **" +
        j.prompt +
        "**\n编号 `" +
        j.id +
        "`" +
        (j.due ? "\n下次执行 " + formatTime(j.due, config.TIME_ZONE) : ""),
    );
  const save = (change) => e.update(sid, change);
  const hint = usage[cmd];
  switch (cmd) {
    case "/context":
      return reply(describeSession(e, m));
    case "/project":
      return reply(projectCommand(e.projects, sid, arg));
    case "/sop":
      return e.handbook.command(m, arg, reply);
    case "/source":
      return e.handbook.source(m, arg, reply);
    case "/stats": {
      const report = rollup(e, sid, Number(arg || 7));
      return show("近 " + report.days + " 天的会话统计", statsText(report));
    }
    case "/chart": {
      const [kind, title, ...data] = split(arg);
      const rows = data.map((x) => {
        const sep = x.lastIndexOf("=");
        if (sep <= 0 || !x.slice(sep + 1).trim())
          throw Error("/chart bar | 完成数量 | 周一=4 | 周二=8");
        return { label: x.slice(0, sep), value: Number(x.slice(sep + 1)) };
      });
      await d.send(m, "interactive", chart(title, rows, kind), m.key);
      return true;
    }
    case "/story":
      return e.stories.command(m, arg, reply);
    case "/check":
    case "/验收":
      return e.checks.chatTest(m);
    case "/start":
    case "/help":
      return show(
        "使用指南",
        groups
          .map(([title, text]) => "**" + title + "**\n" + text)
          .join("\n\n"),
      );
    case "/clear": {
      const existed = e.hasContext(sid);
      await e.clear(sid, speaker);
      await d.reaction(m, existed ? "DONE" : "ThumbsDown");
      return true;
    }
    case "/stop": {
      const slot = e.runtime.running.get(sid);
      if (slot && slot.run.speaker !== speaker) admin();
      return reply(
        e.runtime.interrupt(sid) ? "已请求中止" : "当前没有运行中的任务",
      );
    }
    case "/retry": {
      const r = db.get("run", db.get("lastRun", sid, ""));
      if (!r || !["failed", "stopped"].includes(r.state))
        return reply("没有可以恢复的任务");
      if (r.speaker !== speaker) admin();
      if (r.dispatch) return reply("请在原会话重新发起 /wake 并确认投递");
      return reply(e.retry(r) ? "已安排重试" : "该轮已经重试过");
    }
    case "/debug": {
      const r = db.get("run", db.get("lastRun", sid, ""));
      return reply(
        [
          "chat_id · `" + sid + "`",
          "chat_type · " + (m.dm ? "p2p" : "group"),
          "message_id · `" + m.mid + "`",
          "sender · `" + speaker + "`",
          "session · `" + (e.hasContext(sid) ? sid : "none") + "`",
          "speaker · `" + (s.speaker || "none") + "`",
          "模型 " + selection(e, s, speaker).model,
          "最近一轮 " + (r ? r.id + " · " + r.state : "无"),
          "后台任务 " + jobs.active(sid).length,
          "服务 " + (config.demo ? "本地演示" : "飞书长连接"),
        ].join("\n"),
      );
    }
    case "/gateway": {
      admin();
      if (a) {
        if ((b && b !== "strict") || rest.length || (m.dm && b))
          throw Error("严格路由仅能在群里使用 /gateway 节点名 strict");
        e.models.assign(chat, a, b === "strict");
        e.pump();
        e.work.tick();
      }
      const queued = db.first(
        "SELECT count(*) n FROM queue WHERE state='pending' AND json_extract(body,'$.chat')=?",
        chat,
      ).n;
      const policy = e.models.route(chat);
      const route =
        policy.name +
        (policy.strict ? " · 严格路由" : "") +
        (policy.online ? " · 在线" : " · 离线") +
        (policy.strict && !policy.online ? "，新任务保留在队列中" : "");
      return show(
        "群模型路由",
        "当前配置 " +
          route +
          "\n群内等待执行 " +
          queued +
          " 条\n" +
          e.models
            .status()
            .map((n) => n.name + " · " + n.models.join("、"))
            .join("\n") +
          "\n使用 /gateway main 返回主节点",
      );
    }
    case "/ops": {
      admin();
      if (a === "token") return issue(e, m);
      if (!["revoke", "status"].includes(a))
        return reply(
          "发送 /ops token 私下获取工作台登录码，/ops revoke 注销登录，/ops status 查看运行状态。",
        );
      if (a === "revoke") {
        personal();
        invalidate(e, speaker);
        return reply("已注销你的工作台会话及待使用登录码");
      }
      const counts = db.rows(
        "select state,count(*) n from queue group by state",
      );
      return show(
        "运行状态",
        "运行中 " +
          e.pending.size +
          " / " +
          config.WORKERS +
          "\n后台任务 " +
          jobs.active().length +
          "\n" +
          counts.map((r) => r.state + " " + r.n).join("\n") +
          "\n待人工检查 " +
          db.list("dead").length,
      );
    }
    case "/session":
      admin();
      return reply(sessionSettings(e, m, a, words.slice(1).join(" ")));
    case "/prompt":
      admin();
      return reply(configureInstructions(e, m, arg));
    case "/name":
      save({ alias: clip(requireText(arg, "/name 会话名称"), 56) });
      return reply("会话名称已更新");
    case "/keep":
      admin();
      if (!s.speaker) throw Error("没有可沿用的发言人");
      e.enqueue(
        wake(s, "operator", requireText(arg, "/keep 提示词"), m.key, {
          kind: m.kind,
          parent: m.parent,
          mid: m.mid,
          people: m.people,
          files: m.files,
          operator: speaker,
        }),
      );
      return true;
    case "/model": {
      const picker = pick(e, s, speaker);
      if (!arg && !picker.personalFor && !isAdmin)
        return reply(
          sponsorOf(e, s)
            ? "当前模型由赞助人选择"
            : "管理员管理群模型，发送 /agentplan on 后可为个人额度选择模型",
        );
      if (!arg) {
        if (!picker.models.length) throw Error("此会话没有可用的模型");
        await e.ask(m, { kind: "model", ...picker });
        return true;
      }
      if (a === "default" || !picker.personalFor) admin();
      if (arg === "default") return reply("默认模型 " + e.defaultModel());
      const value = a === "default" ? arg.slice(7).trim() : arg;
      const available = a === "default" ? config.MODELS : picker.models;
      if (!available.includes(value))
        throw Error("可用模型为 " + available.join("、"));
      if (a === "default") chooseDefault(e, value);
      else if (picker.personalFor) setPreference(e, speaker, { model: value });
      else if (sponsorOf(e, s)) throw Error("由赞助人选择模型");
      else chooseTeamModel(e, s, value);
      return reply("已选择 " + value + "，下轮生效");
    }
    case "/usage":
      await account(e, m, "usage", a || "period");
      return true;
    case "/sponsor": {
      if (m.dm) throw Error("私聊请使用 /agentplan on");
      if (a && !["on", "off", "status"].includes(a))
        throw Error("用法 /sponsor on、off 或 status");
      if (!a || a === "on") {
        if (!config.personal.has(speaker) || db.get("unbound", speaker))
          throw Error("请先通过 /agentplan bind 检查个人密钥");
        if (!preference(e, speaker).model)
          throw Error("没有支持个人密钥的模型");
        if (s.sponsor && s.sponsor !== speaker && !isAdmin)
          throw Error("请先由原赞助人解除赞助");
        save({ sponsor: speaker });
        return reply("当前会话后续请求将使用你的额度");
      }
      if (a === "off") {
        if (!s.sponsor)
          return reply(
            sponsorOf(e, s)
              ? "本话题沿用群赞助，请在群主会话使用 /sponsor off。"
              : "当前会话没有赞助人",
          );
        if (s.sponsor !== speaker) admin();
        save({ sponsor: null });
        return reply(
          s.root && db.get("session", s.chat)?.sponsor
            ? "已解除话题赞助，恢复群级赞助"
            : "已解除赞助",
        );
      }
      await account(e, m, "account");
      return true;
    }
    case "/agentplan": {
      const bound = config.personal.has(speaker);
      if (a === "bind" || a === "on") {
        if (!bound)
          throw Error(
            "请在本地环境变量 PERSONAL_KEYS 中配置个人密钥引用并重启，切勿在聊天中粘贴密钥。",
          );
        db.delete("unbound", speaker);
        if (a === "on") {
          if (!preference(e, speaker).models.length)
            throw Error("没有支持个人密钥的模型");
          setPreference(e, speaker, { personal: true });
        }
        return reply(a === "on" ? "已为你的请求启用个人额度" : "个人密钥可用");
      }
      if (a === "off") {
        if (db.get("enforce", "all"))
          throw Error("当前要求使用个人额度，暂时不能关闭。");
        setPreference(e, speaker, { personal: false });
        return reply("已切回团队额度");
      }
      if (a === "logout") {
        db.put("unbound", speaker, true);

        for (const session of db.list("session", null, -1))
          if (session.sponsor === speaker)
            e.update(session.sid, { sponsor: null });
        return reply("已解除个人绑定和赞助。删除凭据需在宿主机移除环境配置。");
      }
      if (a === "enforce") {
        admin();
        if (b && !["on", "off"].includes(b))
          throw Error("使用 /agentplan enforce on 或 off");
        if (["on", "off"].includes(b)) db.put("enforce", "all", b === "on");
        return reply(
          "强制个人额度 " + (db.get("enforce", "all") ? "开启" : "关闭"),
        );
      }
      if (a === "announce") {
        admin();
        if (m.dm) throw Error("请在群内发送公告");
        return show(
          "个人额度设置",
          "请使用 /agentplan bind 检查绑定，再发送 /agentplan on 启用个人额度。请勿在群里发送密钥。",
        );
      }
      if (a && a !== "status")
        throw Error(
          "用法 /agentplan status、bind、on、off、logout、enforce 或 announce",
        );
      await account(e, m, "account");
      return true;
    }
    case "/admin": {
      admin();
      if (!a || a === "list") return reply(db.list("admin").join("\n"));
      const who = m.people[0] || b;
      if (!who || !["add", "remove"].includes(a)) throw Error(hint);
      if (a === "add") db.put("admin", who, who);
      else {
        if (config.ADMIN_IDS.includes(who) || db.list("admin").length <= 1)
          throw Error("不能移除初始管理员或最后一名管理员");
        forgetOwner(db, who);
        db.delete("admin", who);
        invalidate(e, who);
      }
      db.log(sid, "access.change", { speaker, a, who });
      return reply("管理员设置已更新");
    }
    case "/quiet":
      admin();
      if (["on", "off"].includes(a)) db.put("quiet", chat, a === "on");
      return reply("群静默模式 " + (db.get("quiet", chat) ? "开启" : "关闭"));
    case "/onboard":
      return e.welcome.command(m, arg, reply);
    case "/ack": {
      if (a === "update") {
        const ids = members(rest.join(" "), m);
        const row = await reviseSeats(e, m, b, ids);
        return reply(
          row.state === "done"
            ? "确认已完成"
            : "已更新名单，共 " + row.people.length + " 人",
        );
      }
      if (a === "get") {
        const p = db.get("panel", b || "");
        if (!p || p.sid !== sid || p.kind !== "ack")
          throw Error("找不到该确认单");
        const r = requirements(p);
        return reply(
          "已确认 " +
            r.collected +
            "/" +
            p.people.length +
            "，要求 " +
            r.count +
            " 人\n" +
            p.people
              .map(
                (u) =>
                  u +
                  " " +
                  (p.votes[u] ? "已由 " + p.votes[u] + " 确认" : "待确认"),
              )
              .join("\n"),
        );
      }
      const people = members(left, m);
      const proxy = right
        ? right.match(/ou_[a-zA-Z0-9_]+/)?.[0] || m.people.at(-1)
        : null;
      if (proxy && people.includes(proxy))
        people.splice(people.indexOf(proxy), 1);
      const threshold = /^\[(all|any|\d+)\]/.exec(left)?.[1] || "all";
      const spec = {
        kind: "ack",
        threshold,
        question: requireText(
          left.replace(/^\[(all|any|\d+)\]\s*/, ""),
          "/ack [any] @成员 确认事项",
        ),
        people: people.length ? people : [speaker],
        proxy,
        onComplete: last,
      };
      requirements({ ...spec, votes: {} });
      await e.ask(m, spec);
      return true;
    }
    case "/marks": {
      const rows = marks(db, sid, arg);
      return reply(
        rows
          .slice(0, 30)
          .map(
            (x) =>
              formatTime(x.at, config.TIME_ZONE) +
              " · " +
              x.key +
              " · " +
              x.who +
              " · " +
              x.option,
          )
          .join("\n") || "尚无记录",
      );
    }
    case "/poll":
    case "/ask": {
      const [question, ...options] = split(arg);
      const spec = pollConfig(question, options);
      await e.ask(m, { ...spec, kind: cmd === "/poll" ? "poll" : "choice" });
      return true;
    }
    case "/parallel":
    case "/tasks":
      return e.work.command(m, cmd, arg, reply);
    case "/job": {
      const item = jobs.schedule(m, b, a, rest.join(" "), isAdmin);
      return reply(
        (item.paused ? "已暂停 " : "已更新 ") + item.id + "　" + item.prompt,
      );
    }
    case "/jobs":
      return reply(
        jobs
          .active(sid)
          .map(
            (j) =>
              "`" +
              j.id +
              "` " +
              (j.paused ? "已暂停 · " : "") +
              j.kind +
              " · " +
              j.prompt +
              (j.due ? "\n" + formatTime(j.due, config.TIME_ZONE) : ""),
          )
          .join("\n\n") || "没有后台任务",
      );
    case "/cancel":
      if (a && e.work.cancel(m, a)) return reply("已取消 " + a);
      jobs.cancel(sid, requireText(a, "/cancel 编号"), speaker, isAdmin);
      return reply("已取消 " + a);
    case "/sleep":
    case "/remind":
      return job(
        jobs.create(
          m,
          "clock",
          words.slice(1).join(" "),
          a?.includes("T") ? { at: a } : { delay: a },
        ),
      );
    case "/routine": {
      if (
        [
          "set",
          "set-item",
          "run",
          "remove",
          "get",
          "list",
          "set-group",
          "quota",
        ].includes(a)
      )
        return reply(manageRoutine(e, m, arg));
      const fresh = a === "fresh";
      const args = fresh ? words.slice(1) : words;
      if (args.length < 6) throw Error(hint);
      return job(
        jobs.create(m, "cron", args.slice(5).join(" "), {
          cron: args.slice(0, 5).join(" "),
          fresh,
        }),
      );
    }
    case "/event":
      return job(jobs.create(m, "event", right, { match: requireText(left) }));
    case "/subscribe": {
      admin();
      if (a === "rerun") return reply(replay(e, m, b, rest[0]));
      return job(subscribe(e, m, left, right, last));
    }
    case "/listen":
      return job(watchEvent(jobs, m, left, right, last));
    case "/state":
      return reply(jobState(db, m, a, b, rest.join(" "), isAdmin));
    case "/hook":
      admin();
      return job(
        jobs.create(m, "hook", requireText(right, hint), {
          match: left,
          filter: last,
        }),
      );
    case "/work": {
      personal();
      const result = await e.tools.execute(
        sid,
        requireText(arg, "/work ls -l"),
        AbortSignal.timeout(15000),
      );
      return reply(
        "```text\n" + clip(result, 12000).replaceAll("```", "` ` `") + "\n```",
      );
    }
    case "/watch": {
      personal();
      if (!right || !last) throw Error(hint);
      const sample = await jobs.sample("watch", right, sid);
      return job(
        jobs.create(m, "watch", last, {
          every: left,
          check: right,
          last: sample,
        }),
      );
    }
    case "/history":
      return reply(
        db
          .list("incoming", sid, 15)
          .reverse()
          .map((row) => row.speaker + " · " + clip(row.text, 200))
          .join("\n") || "没有历史消息",
      );
    case "/summary":
      if (arg === "group") {
        admin();
        if (m.root || m.dm) throw Error("请在群主流执行群消息总结");
        const last = await e.port.recent(chat, 40);
        m.material = last
          .filter((row) => row.mid !== m.mid)
          .map((row) => ({
            at: row.time,
            author: row.speaker,
            text: clip(row.text, 700),
          }));
      }
      m.text = "请总结当前会话的决定、争议和待办。" + arg;
      return false;
    case "/trace": {
      admin();
      const run = a || db.get("lastRun", sid);
      if (!run) return reply("暂无执行记录");
      const rows = db.trace({ sid, run, limit: 30 });
      return reply(
        rows
          .map(
            (x) =>
              formatTime(x.at, config.TIME_ZONE) +
              " · " +
              x.event +
              " · " +
              clip(
                x.payload.text ||
                  x.payload.reason ||
                  x.payload.name ||
                  x.payload.state,
                100,
              ),
          )
          .join("\n") || "没有匹配记录",
      );
    }
    case "/feedback": {
      const panels = db
        .list("panel", sid, 200)
        .filter((x) => x.kind === "rating");
      if (a === "list")
        return reply(
          panels
            .slice(0, 25)
            .map(
              (x) =>
                x.id +
                " · " +
                (x.category || "综合") +
                " · " +
                x.question +
                " (" +
                Object.keys(x.votes).length +
                ")",
            )
            .join("\n") || "还没有邀请过评价",
        );
      if (a === "show") {
        const item = panels.find((x) => x.id === b);
        if (!item) throw Error("未找到评价");
        const source = (item.questionIds || [])
          .map((id) => db.get("incoming", id))
          .filter((x) => x && x.sid === sid)
          .map((x) => x.text)
          .join("\n");
        const run = db.get("run", item.run || "");
        return reply(
          [
            item.question,
            "原始提问",
            source || "无记录",
            "当时结论",
            run?.sid === sid ? clip(run.answer, 4800) : "无记录",
          ].join("\n\n"),
        );
      }
      const { totals, legacy } = feedbackTotals(panels);
      return show(
        "近期评价",
        "共 " +
          panels.length +
          " 次邀请，收到 " +
          (totals.reduce((a, b) => a + b, 0) + legacy) +
          " 条反馈\n" +
          choices.map((v, i) => v + " " + totals[i]).join("\n") +
          (legacy ? "\n旧版部分解决 " + legacy : ""),
      );
    }
    case "/remember":
    case "/skill": {
      if (cmd === "/skill") {
        if (!arg || (a === "list" && right === undefined)) {
          const numbered = /^\d+$/.test(b);
          return reply(
            menu(
              manuals(e, sid),
              words.slice(numbered ? 2 : 1).join(" "),
              numbered ? Number(b) : 1,
            ),
          );
        }
        if (a === "read" && right === undefined) {
          const part = readManual(e, sid, b, rest.length ? Number(rest[0]) : 1);
          return reply(part.source + "\n" + part.excerpt);
        }
        admin();
        if (a === "describe" && left.includes(" ")) {
          if (!right || last !== undefined)
            throw Error("请用 /skill describe 编号 | 摘要");
          return reply(describe(e, sid, left.split(/\s+/)[1], right));
        }
        if (a === "reset" && right === undefined)
          return reply(describe(e, sid, b));
      }
      const p = library.save(
        sid,
        speaker,
        left,
        right,
        cmd === "/skill" ? "skill" : "note",
      );
      return reply("已保存 " + p.name + " · " + p.key + " v" + p.version);
    }
    case "/wiki":
      if (["share", "shares", "unshare"].includes(a))
        return reply(await grantCommand(e, m, a, b, ...rest));
      if (!arg)
        return reply(
          library
            .list(sid)
            .map((p) => p.key + " · " + p.name + " v" + p.version)
            .join("\n") || "暂无知识条目",
        );
      if (a === "versions")
        return reply(
          revisions(library, sid, b)
            .map(
              (x) =>
                "v" +
                x.version +
                " · " +
                formatTime(x.updated, config.TIME_ZONE) +
                " · " +
                x.length +
                " 字",
            )
            .join("\n"),
        );
      if (a === "diff")
        return reply(printChanges(compare(library, sid, b, ...rest)));
      if (a === "topics") {
        admin();
        const page = library.pin(m, b, rest[0]);
        return reply(
          rest[0] === "on"
            ? "本群各话题可读取 " +
                page.name +
                " v" +
                page.version +
                "。新版本需再次开启。"
            : "已关闭话题共享。",
        );
      }
      if (a === "remove") {
        admin();
        library.remove(sid, b);
        return reply("已移除");
      }
      if (a === "restore") {
        admin();
        return reply(
          "已恢复 " + library.restore(sid, b, Number(rest[0]), speaker).name,
        );
      }
      return reply(library.read(sid, a, b).text);
    case "/search":
      return reply(
        library
          .search(sid, requireText(arg))
          .map(
            (p) =>
              "**" +
              p.title +
              "** · v" +
              p.version +
              " · 第 " +
              p.line +
              " 行" +
              (p.heading ? " · " + p.heading : "") +
              "\n" +
              p.excerpt +
              "\n查看原文 /wiki " +
              p.key +
              " " +
              p.version,
          )
          .join("\n\n") || "没有匹配条目",
      );
    case "/read": {
      const section = await readPortion(e.tools, sid, a, b);
      return reply(
        "第 " +
          section.part +
          " / " +
          section.total +
          " 段\n\n" +
          (section.text || "文件中没有可复制文字"),
      );
    }
    case "/files":
      return reply((await e.tools.list(sid)).join("\n") || "工作目录为空");
    case "/export": {
      admin();
      const bytes = await e.tools.read(sid, arg);
      const image = /\.(png|jpg|jpeg|gif|webp)$/i.test(arg);
      const content = await e.port.upload(arg, bytes, image);
      await d.send(m, image ? "image" : "file", content, m.key);
      return true;
    }
    case "/doc": {
      personal();
      if (!b) throw Error(hint);
      if (a === "refresh") {
        const page = library.read(sid, b);
        if (page.sid !== sid || !page.origin) throw Error("该笔记没有外部来源");
        const text = await e.port.document(page.origin);
        const result = library.save(
          sid,
          speaker,
          page.name,
          text,
          "doc",
          page.origin,
        );
        return reply("已从飞书同步 " + result.name + " v" + result.version);
      }
      if (a === "publish") {
        const page = library.read(sid, b);
        if (
          page.text.split("\n").length > 50 ||
          page.text.split("\n").some((x) => x.length > 1500)
        )
          throw Error("文档超过单次发布限制，请拆分后发布");
        return reply(await e.port.publish(page.name, page.text));
      }
      const token = b.match(/\/docx\/([a-zA-Z0-9]+)/)?.[1] || b;
      if (!/^[a-zA-Z0-9]+$/.test(token)) throw Error(hint);
      if (a === "watch")
        return job(
          jobs.create(
            m,
            "doc",
            (rest[0]?.startsWith("idle=") ? rest.slice(1) : rest).join(" ") ||
              "文档内容有更新 " + token,
            {
              idle: rest[0]?.startsWith("idle=") ? rest[0].slice(5) : null,
              check: token,
              last: await jobs.sample("doc", token, sid),
            },
          ),
        );
      const doc = await e.port.document(token);
      if (a === "read") return reply(clip(doc, 16000));
      if (a === "import")
        return reply(
          "已导入 " +
            library.save(
              sid,
              speaker,
              rest.join(" ") || token,
              doc,
              "doc",
              token,
            ).key,
        );
      throw Error(hint);
    }
    case "/review": {
      personal();
      if (a === "watch")
        return job(
          jobs.create(m, "review", "检查 PR 变化 " + b, {
            check: b,
            last: await jobs.sample("review", b, sid),
          }),
        );
      return reviewFlow(e, m, arg, reply);
    }
    case "/sql":
      return e.databases.command(m, arg, reply);
    case "/db": {
      admin();
      const table = "data:" + sid;
      if (a === "list")
        return reply(
          db
            .list(table)
            .map((r) => r.key)
            .join("\n") || "空表",
        );
      if (!b) throw Error(hint);
      if (a === "get") return reply(db.get(table, b)?.value || "未找到");
      if (a === "delete") {
        db.delete(table, b);
        return reply("已删除");
      }
      if (a === "put") {
        db.put(table, b, {
          key: b,
          value: requireText(rest.join(" ")),
          speaker,
          updated: now(),
        });
        return reply("已保存");
      }
      throw Error(hint);
    }
    case "/image": {
      admin();
      const ref = await resource(e, m, arg, await e.tools.read(sid, arg));
      await d.rich(m, ref, m.key);
      return true;
    }
    case "/browser": {
      personal();
      save({ speaker });
      const result = await e.rooms.use(
        sid,
        a || "read",
        words.slice(1).join(" "),
      );
      if (a === "handoff") {
        await e.requestBrowser(m);
        return true;
      }
      if (a === "screenshot") {
        await d.rich(m, await resource(e, m, "browser.png", result), m.key);
        return true;
      }
      return reply(
        typeof result === "string"
          ? result
          : clip(result.title + "\n" + result.text, 2500),
      );
    }
    case "/chat":
    case "/fork": {
      admin();
      if (cmd === "/chat" && a === "link") {
        const target = m.dm ? b : chat;
        const period = (m.dm ? rest[0] : b) || "permanently";
        const s = db.get("session", target || "");
        if (
          !s ||
          s.dm ||
          s.root ||
          db.get("removed", target) ||
          !e.allowed(speaker, target) ||
          !["week", "year", "permanently"].includes(period)
        )
          throw Error("请指定已接入的群，期限可选 week、year、permanently");
        return reply(await e.port.share(target, period));
      }
      const people = [...new Set([speaker, ...members(arg, m)])];

      const topic = a === "topic";
      const name = requireText(
        (topic ? left.slice(5) : left).replace(/(?:^|\s)@[^\s]+/g, "").trim(),
        cmd + " 新群名称",
      );
      const row = await e.directory.make(m, name, people, {
        topic,
        copy: cmd === "/fork",
        description: right,
      });
      return reply(
        "已创建 " +
          row.target +
          (row.copy ? "，并带入文字上下文" : "") +
          (row.noticeError ? "。群提示暂未发送，将自动重试。" : ""),
      );
    }
    case "/wake":
      return prepareDispatch(e, m, arg);
    case "/tokens": {
      const r = await tokenCount(
        e.tools,
        sid,
        a,
        arg.slice(a?.length || 0).trim(),
      );
      return reply(
        r.tokens +
          " tokens · " +
          r.characters +
          " 个字符 · " +
          r.encoding +
          "（计费按实际模型返回值）",
      );
    }
    case "/send":
    case "/send-card":
    case "/reply":
    case "/edit":
    case "/reflux":
      return reply(await outgoing(e, m, cmd, arg));
    default:
      return false;
  }
}
