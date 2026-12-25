import { createReader } from "./reader.js";
import { createInspector } from "./inspection.js";
const $ = (q) => document.querySelector(q);
const el = (tag, text, cls) => {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
};
const button = (label, fn, cls = "") => {
  const b = el("button", label, cls);
  b.type = "button";
  b.onclick = async () => {
    b.disabled = true;
    try {
      await fn();
    } catch (err) {
      notify(err.message);
    } finally {
      b.disabled = false;
    }
  };
  return b;
};
const stamp = (at) =>
  new Date(at).toLocaleTimeString("zh-CN", { hour12: false });
const date = (at) => new Date(at).toLocaleString("zh-CN", { hour12: false });
const titles = {
  jobs: "后台任务",
  wiki: "知识库",
  trace: "执行记录",
  service: "接入检查",
  stories: "需求澄清",
  usage: "会话统计",
};
const states = {
  running: "运行中",
  done: "完成",
  waiting: "等待确认",
  silent: "静默结束",
  failed: "失败",
  stopped: "已中止",
};
const badges = {
  DONE: "✅",
  WHAT: "❓",
  THINKING: "💭",
  SILENT: "🔕",
  Get: "👌",
};
const localRooms = [
  { sid: "studio", alias: "项目讨论组" },
  { sid: "studio/plan", alias: "话题 · 本周计划" },
  { sid: "private", alias: "与工头私聊" },
];
let statsDays = 7;
let state = null,
  sid = "",
  view = "chat",
  snapshot = "",
  working = false,
  alertTimer,
  auth = sessionStorage.getItem("control") || "";
function notify(text) {
  $("#toast").textContent = text;
  $("#toast").hidden = false;
  clearTimeout(alertTimer);
  alertTimer = setTimeout(() => ($("#toast").hidden = true), 3200);
}
async function api(path, data) {
  const response = await fetch(path, {
    method: data ? "POST" : "GET",
    headers: {
      Authorization: auth ? "Bearer " + auth : "",
      "X-Foreman": "demo",
      "Content-Type": "application/json",
    },
    body: data ? JSON.stringify(data) : undefined,
  });
  const out = await response.json();
  if (response.status === 401 && !$("#login").open) $("#login").showModal();
  if (!response.ok) throw Error(out.error);
  return out;
}
function choose(next) {
  inspector.reset();
  reader.reset();
  sid = next;
  snapshot = "";
  refresh();
}
function switchTo(next) {
  view = next;
  snapshot = "";
  refresh();
}
function target() {
  const [chat, root] = sid.split("/");
  return {
    chat,
    root,
    speaker: $("#speaker").value,
    mention: $("#mention").checked,
  };
}
async function send(text) {
  if (!text.trim()) return;
  const response = await api("/api/demo", { ...target(), text });
  if (response.status === "ignore") notify("未触发，请在多人群里 @ 机器人");
  else {
    $("#text").value = "";
    position = "";
  }
  await refresh();
}
function rich(text) {
  const p = el("p");
  for (const s of String(text).split(/(\*\*[^*]+\*\*|`[^`]+`)/g)) {
    if (s.startsWith("**") && s.endsWith("**"))
      p.append(el("b", s.slice(2, -2)));
    else if (s.startsWith("`") && s.endsWith("`"))
      p.append(el("code", s.slice(1, -1)));
    else
      p.append(
        document.createTextNode(s.replace(/<at id=([^>]+)><\/at>/g, "@$1")),
      );
  }
  return p;
}
function component(x, mid) {
  if (x.tag === "chart")
    return histogram(
      "图表数据",
      x.chart_spec.data[0].values.map((d) => [d.label, d.value]),
    );
  if (x.tag === "markdown") return rich(x.content);
  if (x.tag === "div" && x.text?.tag === "plain_text")
    return el("p", x.text.content);
  if (x.tag === "hr") return el("hr");
  if (x.tag === "button" && (x.disabled || !x.behaviors?.[0]?.value)) {
    const b = el("button", x.text.content);
    b.disabled = true;
    return b;
  }
  if (x.tag === "button")
    return button(
      x.text.content,
      async () => {
        if (x.confirm && !window.confirm(x.confirm.text.content)) return;
        const out = await api("/api/demo", {
          ...target(),
          type: "button",
          mid,
          value: x.behaviors[0].value,
        });
        if (!out.ok) notify("操作无效，请检查权限或卡片状态");
        else if (x.behaviors[0].value.key.startsWith("vote:")) position = "";
        await refresh();
      },
      x.type === "primary_filled" ? "primary" : x.type,
    );
  if (x.tag === "collapsible_panel") {
    const fold = el("details");
    fold.dataset.fold = mid + x.header.title.content;
    fold.append(
      el("summary", x.header.title.content),
      ...x.elements.map((c) => component(c, mid)),
    );
    return fold;
  }
  const row = el("div", null, "row");
  for (const col of x.columns || [])
    row.append(...col.elements.map((c) => component(c, mid)));
  return row;
}
function message(m) {
  const mine = m.speaker !== "assistant";
  const node = el("div", null, "message" + (mine ? " mine" : ""));
  const who = mine ? (m.speaker === "owner" ? "管理员" : "普通成员") : "工头";
  node.append(
    el("div", who + "　" + stamp(m.at) + " " + (badges[m.emoji] || ""), "who"),
  );
  if (m.type === "interactive") {
    const card = el(
      "div",
      null,
      "card " + (m.body.header?.template || "compact"),
    );
    const header = el("h3", m.body.header?.title.content);
    if (m.body.header?.subtitle)
      header.append(el("small", m.body.header.subtitle.content));
    const box = el("div", null, "card-body");
    box.append(...m.body.body.elements.map((x) => component(x, m.mid)));
    if (m.body.header) card.append(header);
    card.append(box);
    node.append(card);
  } else {
    const bubble = rich(
      m.body.text ||
        m.body.zh_cn?.content
          ?.map((line) =>
            line
              .map((x) =>
                x.tag === "emotion"
                  ? ":" + x.emoji_type + ":"
                  : x.tag === "at"
                    ? "@" + (x.user_name || x.user_id)
                    : x.text || "",
              )
              .join(""),
          )
          .join("\n")
          .trim() ||
        "附件",
    );
    bubble.className = "bubble";
    node.append(bubble);
    if (!mine) {
      const emoji = button("👍", async () => {
        await api("/api/demo", {
          ...target(),
          type: "emoji",
          mid: m.mid,
          emoji: "THUMBSUP",
        });
        notify("已添加表情，10 秒内的表情会合并处理");
      });
      emoji.title = "添加表情";
      node.append(" ", emoji);
    }
  }
  return node;
}
function blank(title, text, options = []) {
  const node = el("div", null, "blank");
  node.append(
    el("h2", title),
    el("p", text),
    ...options.map((x) => button(x, () => send(x))),
  );
  return node;
}
function record(title, tag, text) {
  const node = el("article", null, "record");
  node.append(el("small", tag), el("strong", title));
  if (text) node.append(el("p", text, "detail"));
  return node;
}
function metrics(items) {
  const node = el("div", null, "metrics");
  for (const [key, val] of Object.entries(items)) {
    const c = el("div");
    c.append(el("strong", Number(val).toLocaleString()), el("small", key));
    node.append(c);
  }
  return node;
}
function operation(label, route, data) {
  return button(label, async () => {
    if (!confirm("确认" + label + "？")) return;
    const response = await api("/api/" + route, { sid, ...data });
    if (response.ok === false) notify("状态已变化，请刷新查看");
    await refresh();
  });
}
const reader = createReader({
  el,
  button,
  record,
  api,
  date,
  notify,
  reload: () => {
    snapshot = "";
    refresh();
  },
});
const inspector = createInspector({
  el,
  button,
  record,
  metrics,
  date,
  stamp,
  api,
  states,
  notify,
  refresh: () => {
    snapshot = "";
    refresh();
  },
});
function feed() {
  if (view === "chat") {
    if (!state.demo)
      return state.runs.length
        ? state.runs.map((r) =>
            record(
              r.title,
              date(r.start) + " · " + states[r.state],
              r.answer || r.error || r.status,
            ),
          )
        : [
            blank(
              "等待飞书消息",
              "向已接入的机器人发送消息后，这里会显示本轮任务和回答。",
            ),
          ];
    return state.chat.length
      ? state.chat.map(message)
      : state.local
        ? [
            blank("向本机模型提问", "消息在本机处理，飞书收发由模拟器演示。", [
              "请用两句话介绍你自己。",
              "/model",
              "/help",
            ]),
          ]
        : [
            blank(
              "在这里试用工头",
              "消息只保存在这台电脑。下方示例可以体验卡片和任务，演示模式使用固定回复。",
              [
                "5秒后提醒我喝水",
                "/ask 先看哪一项？ | 进度 | 风险",
                "慢任务，试试中止按钮",
              ],
            ),
          ];
  }
  if (view === "trace") return inspector.list(state.events);
  if (view === "service") return inspector.service(state.service);
  if (view === "jobs") {
    const background = state.background.map((b) => {
      const note = b.branches
        .map((x) => x.status + " · " + x.title.slice(0, 60))
        .join("\n");
      const node = record(b.title, "并行分析 · " + b.id, note);
      node.append(
        operation("取消分析", "cancel-batch", { sid: b.sid, id: b.id }),
      );
      return node;
    });
    return background.length || state.jobs.length
      ? background.concat(
          state.jobs.map((j) => {
            const node = record(
              j.prompt,
              (j.paused ? "已暂停 · " : "") + j.kind + "  ·  " + j.id,
              j.due ? "下次执行 " + date(j.due) : "等待匹配事件",
            );
            node.append(
              operation(j.paused ? "恢复计划" : "暂停计划", "schedule", {
                id: j.id,
                sid: j.sid,
                action: j.paused ? "resume" : "pause",
              }),
              operation("取消任务", "cancel", { sid: j.sid, id: j.id }),
            );
            return node;
          }),
        )
      : [
          blank(
            "暂无后台任务",
            "使用 /sleep 5m 检查结果 或 /routine 0 9 * * 1-5 整理计划 创建任务。",
          ),
        ];
  }
  if (view === "stories") return storiesView();
  if (view === "wiki") {
    if (state.hits) return reader.results(sid, state.hits);
    const nodes = state.pages.map((p) => reader.preview(sid, p));
    for (const p of state.proposals)
      nodes.unshift(
        record(
          p.title,
          "手册审阅 · " + p.id,
          {
            open: "待审阅",
            published: "已发布",
            declined: "退回",
            stale: "需要重新审阅",
          }[p.state] +
            " · " +
            p.reviewer,
        ),
      );
    for (const p of state.sources)
      nodes.unshift(
        record(p.name, "来源 · " + p.kind, p.error || "同步于 " + date(p.last)),
      );
    return nodes.length
      ? nodes
      : [
          blank(
            "为这个会话添加资料",
            "在会话中发送 /remember 标题 | 正文。使用 /search 关键词 召回相关内容。",
          ),
        ];
  }

  return statsView(state.report);
}

function storiesView() {
  const names = {
    draft: "草稿",
    pending: "等待确认",
    ready: "待合并",
    applied: "已合并",
  };
  if (!state.stories.length)
    return [
      blank(
        "还没有需求记录",
        "先用 /remember 标题 | 需求正文 保存原文，再发送 /story new 笔记编号。",
      ),
    ];
  const output = [];
  for (const item of state.stories) {
    const solved = item.questions.filter((q) => q.choice != null).length;
    const block = record(
      item.name,
      names[item.state] +
        "  ·  第 " +
        item.round +
        " 轮  ·  " +
        date(item.updated),
      "编号 " +
        item.id +
        "　负责人 " +
        item.owner +
        "　已澄清 " +
        solved +
        " / " +
        item.questions.length +
        " 项",
    );
    for (const q of item.questions) {
      const box = el("details", null, "decision");
      box.dataset.fold = q.id;
      box.append(
        el(
          "summary",
          (q.choice == null ? "待确认" : "已选择") + "　" + q.question,
        ),
        el("p", "原文　" + q.before),
      );
      q.options.forEach((option, n) =>
        box.append(
          el(
            "p",
            (q.choice === n ? "✓　" : "　　") + option,
            q.choice === n ? "agreed" : "",
          ),
        ),
      );
      block.append(box);
    }
    if (item.context.length) {
      const notes = el("details", null, "decision");
      notes.dataset.fold = item.id;
      notes.append(el("summary", "需求背景 · " + item.context.length + " 条"));
      for (const n of item.context)
        notes.append(
          el("p", (n.kind === "issue" ? "问题" : "纪要") + "　" + n.content),
        );
      block.append(notes);
    }
    if (item.receipt)
      block.append(
        el("p", "已合并 " + item.receipt.count + " 处修改", "agreed"),
      );
    if (item.state === "ready" && state.demo)
      block.append(
        button("查看合并预览", async () => {
          switchTo("chat");
          await send("/story preview " + item.id);
        }),
      );
    output.push(block);
  }
  return output;
}
function histogram(title, rows) {
  const block = el("section", null, "chart");
  block.append(el("h3", title));
  const max = Math.max(1, ...rows.map(([, v]) => Math.abs(v)));
  for (const [label, value, description] of rows) {
    const row = el("div", null, "chart-row");
    const bar = el("progress");
    bar.max = max;
    bar.value = Math.abs(value);
    bar.setAttribute("aria-label", label);
    row.append(el("span", label), bar, el("b", Number(value).toLocaleString()));
    if (description) row.append(el("small", description));
    block.append(row);
  }
  return block;
}
function statsView(report) {
  if (!report) return [];
  const { ledger, clarity } = report;
  const tabs = el("div", null, "period");
  for (const n of [1, 7, 30, 90]) {
    tabs.append(
      button(
        "近 " + n + " 天",
        async () => {
          statsDays = n;
          snapshot = "";
          await refresh();
        },
        n === statsDays ? "primary" : "",
      ),
    );
  }
  const duration = (ms) => (ms == null ? "—" : (ms / 1000).toFixed(1) + " 秒");
  const output = [
    tabs,
    metrics({
      处理轮次: report.total,
      正常结束: report.finished,
      等待确认: report.waiting,
      执行失败: report.failed,
    }),
    record(
      "中位耗时 " + duration(report.median) + "　P95 " + duration(report.p95),
      "近 " + report.days + " 天",
      "参与 " +
        report.users +
        " 人　后台任务 " +
        report.active +
        " 个　触发 " +
        report.fired +
        " 次",
    ),
  ];
  if (report.daysActive.length)
    output.push(
      histogram(
        "每日处理轮次",
        report.daysActive.map((d) => [
          d.day.slice(5),
          d.total,
          d.tokens.toLocaleString() + " tokens　失败 " + d.failed + " 次",
        ]),
      ),
    );
  output.push(
    metrics({
      "输入 tokens": ledger.input,
      "输出 tokens": ledger.output,
      "缓存 tokens": ledger.cached,
    }),
  );
  if (ledger.models.length)
    output.push(
      histogram(
        "各模型用量",
        ledger.models.map((m) => [
          m.name,
          m.input + m.output,
          m.unpriced ? "未配置单价" : "估算费用 " + m.cost.toFixed(4),
        ]),
      ),
    );
  if (report.tools.length)
    output.push(
      histogram(
        "工具调用",
        report.tools.map((t) => [
          t.name,
          t.total,
          "失败 " + t.failed + " 次　子任务调用 " + t.child + " 次",
        ]),
      ),
    );
  if (report.surveys)
    output.push(
      histogram(
        "回答反馈",
        report.ratingNames.map((name, i) => [name, report.ratings[i]]),
      ),
    );
  output.push(
    record(
      "已回答 " + clarity.answered + " / " + clarity.questions + " 个问题",
      "需求澄清",
      clarity.count + " 项需求，已合并 " + clarity.merged + " 项",
    ),
  );
  if (report.warnings.length) {
    const block = record("异常记录", "共 " + report.warningCount + " 条");
    for (const entry of report.warnings)
      block.append(el("p", stamp(entry.at) + " · " + entry.reason));
    output.push(block);
  }
  return output;
}
function renderRooms() {
  const sessions = new Map(
    (state.demo ? localRooms : []).map((s) => [s.sid, s]),
  );
  for (const s of state.sessions)
    sessions.set(s.sid, { ...sessions.get(s.sid), ...s });
  const label = (s) => s.alias || s.name || s.sid;
  const items = [...sessions.values()];
  $("#rooms").replaceChildren(
    ...items
      .filter((s) => label(s).includes($("#filter").value))
      .map((s) => {
        const node = button(
          "",
          () => choose(s.sid),
          "room" + (s.sid === sid ? " selected" : ""),
        );
        const box = el("span");
        box.append(
          el("strong", label(s)),
          el(
            "small",
            s.sid.includes("/")
              ? "独立话题"
              : s.dm || s.sid === "private"
                ? "私聊"
                : "群聊",
          ),
        );
        node.append(
          el(
            "span",
            s.sid.includes("/")
              ? "#"
              : s.dm || s.sid === "private"
                ? "私"
                : "群",
            "symbol",
          ),
          box,
        );
        return node;
      }),
  );
  $("#choose").replaceChildren(
    ...items.map((s) => new Option(label(s), s.sid, false, s.sid === sid)),
  );
  return sessions.get(sid);
}
let position = "";
function render() {
  const s = renderRooms();
  $("#heading").textContent =
    titles[view] || s?.alias || s?.name || sid || "会话";
  $("#subtitle").textContent =
    (view !== "chat" ? (s?.alias || sid || "全部会话") + "  ·  " : "") +
    (s?.model || state.models[0]) +
    "  ·  " +
    (s?.effort || "auto");
  $("#connection").textContent = state.local
    ? "本机模型"
    : state.demo
      ? "本地演示"
      : state.ws;
  $("#identity").hidden = !state.demo;
  $("#knowledge-filter").hidden = view !== "wiki";
  $("#timeline-filter").hidden = view !== "trace";
  if (view === "service")
    $("#subtitle").textContent = "整个服务 · 各项记录按最近成功时间显示";
  $("#compose").hidden = !state.demo || view !== "chat";
  $("#remote").hidden = !state.rooms.some((r) => r.sid === sid && r.manual);
  for (const b of document.querySelectorAll("nav button"))
    b.classList.toggle("selected", b.dataset.view === view);
  const main = $("#feed");
  const open = new Set(
    Array.from(main.querySelectorAll("details[open]"), (n) => n.dataset.fold),
  );
  const changed = position !== view + "/" + sid;
  position = view + "/" + sid;
  const bottom =
    changed || main.scrollHeight - main.scrollTop - main.clientHeight < 100;
  if (changed) main.scrollTop = 0;
  main.replaceChildren(...feed());
  for (const fold of main.querySelectorAll("details"))
    fold.open = open.has(fold.dataset.fold);
  if (bottom && view === "chat") main.scrollTop = main.scrollHeight;
  const info = $("#activity");
  info.replaceChildren(
    metrics({
      执行轮次: state.runs.length,
      活动任务: state.jobs.length + state.background.length,
    }),
  );
  const run = state.runs[0];
  if (run) {
    const block = record(
      run.title,
      states[run.state] + " · " + run.model,
      run.error || run.status,
    );
    if (run.state === "running")
      block.append(operation("中止任务", "stop", {}));
    if (["failed", "stopped"].includes(run.state) && !run.retried)
      block.append(operation("恢复任务", "retry", { id: run.id }));
    info.append(block);
  }
  const events = state.trace.slice(-14).reverse();
  if (!events.length)
    info.append(el("p", "收到消息后，这里会显示执行步骤和时间。", "muted"));
  const time = el("ul", null, "timeline");
  for (const item of events) {
    const li = el("li");
    li.append(
      el("time", stamp(item.at)),
      document.createTextNode(
        item.payload.text || item.payload.title || item.event,
      ),
    );
    time.append(li);
  }
  info.append(time);
}
async function refresh() {
  if (working) return;
  working = true;
  const requested = sid;
  try {
    const current = view;
    const next = await api("/api/state?sid=" + encodeURIComponent(sid));
    if (current === "usage")
      next.report = await api(
        "/api/stats?sid=" + encodeURIComponent(sid) + "&days=" + statsDays,
      );
    if (current === "trace") next.events = await inspector.load(sid);
    if (current === "wiki") next.hits = await reader.search(sid);
    if (current === "service") next.service = await api("/api/service");
    if (current !== view) return;
    if (requested !== sid) return;
    if (!sid && (next.demo || next.sessions.length)) {
      sid = next.demo ? "studio" : next.sessions[0].sid;
      queueMicrotask(refresh);
      return;
    }
    const data = JSON.stringify({ ...next, now: 0, view });
    if (data !== snapshot) {
      state = next;
      render();
      snapshot = data;
    }
  } catch (err) {
    if (!$("#login").open) notify(err.message);
    $("#connection").textContent = "未连接";
    snapshot = "";
  } finally {
    working = false;
  }
}
$("#unlock").onsubmit = async (ev) => {
  ev.preventDefault();
  const key = $("#password").value.trim();
  try {
    auth = key.startsWith("join_")
      ? (await api("/api/ops/exchange", { code: key })).token
      : key;
  } catch (err) {
    $("#password").setCustomValidity(err.message);
    $("#password").reportValidity();
    $("#password").oninput = () => $("#password").setCustomValidity("");
    return;
  }
  sessionStorage.setItem("control", auth);
  $("#password").value = "";
  $("#login").close();
  await refresh();
};
$("#send").onsubmit = (ev) => {
  ev.preventDefault();
  send($("#text").value).catch((err) => notify(err.message));
};
$("#text").onkeydown = (ev) => {
  if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
    ev.preventDefault();
    $("#send").requestSubmit();
  }
};
$("#filter").oninput = () => renderRooms();
$("#choose").onchange = (ev) => choose(ev.target.value);
for (const node of document.querySelectorAll("nav button"))
  node.onclick = () => switchTo(node.dataset.view);
for (const [label, value] of [
  ["模型", "/model"],
  ["定时提醒", "5秒后提醒我喝水"],
  ["确认卡", "/ack 确认今天的计划"],
  ["重试体验", "模拟失败"],
  ["全部命令", "/help"],
])
  $("#chips").append(button(label, () => send(value)));
$("#download").onclick = async () => {
  const data = await api("/api/export?sid=" + encodeURIComponent(sid));
  const href = URL.createObjectURL(
    new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
  );
  const a = el("a");
  a.download = "trace.json";
  a.href = href;
  a.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
};
let remoteSid, timer;
async function control(kind, extras = {}) {
  try {
    const result = await api("/api/browser", {
      sid: remoteSid,
      kind,
      ...extras,
    });
    if (result.frame)
      $("#frame").src = "data:image/jpeg;base64," + result.frame;
    if (result.released) $("#takeover").close();
  } catch (err) {
    notify(err.message);
    $("#takeover").close();
  }
}
$("#remote").onclick = () => {
  remoteSid = sid;
  $("#takeover").showModal();
  control("frame");
  timer = setInterval(() => control("frame"), 1100);
};
$("#takeover").onclose = () => clearInterval(timer);
$("#frame").onclick = (ev) =>
  control("click", {
    x: (1280 * ev.offsetX) / ev.target.width,
    y: (800 * ev.offsetY) / ev.target.height,
  });
$("#frame").onwheel = (ev) => {
  ev.preventDefault();
  control("wheel", { y: ev.deltaY });
};
$("#release").onclick = () => control("release");
$("#enter").onclick = () => control("key", { key: "Enter" });
$("#type").onkeydown = (ev) => {
  if (ev.key === "Enter" && !ev.isComposing) {
    control("text", { text: ev.target.value });
    ev.target.value = "";
  }
};
refresh();
setInterval(() => {
  if (!document.hidden && !$("#login").open) refresh();
}, 900);
