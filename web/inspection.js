const names = {
  input: "收到提问",
  reply: "回答已发送",
  sent: "消息发送成功",
  start: "开始处理",
  finish: "结束处理",
  "tool.start": "调用工具",
  "tool.finish": "工具已返回",
  "tool.error": "工具执行失败",
  "job.created": "创建计划",
  "job.triggered": "计划触发",
  "job.cancelled": "取消计划",
  "delivery.warning": "发送异常",
  "inbound.error": "入站异常",
  "runtime.error": "处理失败",
  step: "更新进度",
  "knowledge.saved": "保存知识",
  "card.model": "更新模型",
  "card.ack": "收到确认",
};
const fromSource = {
  chat: "用户消息",
  clock: "提醒",
  cron: "周期任务",
  analysis: "分析汇总",
  callback: "卡片选择",
  reaction: "表情",
  worker: "后台分析",
  api: "本机请求",
};
const selector = (id) => document.getElementById(id);
export function createInspector(ui) {
  const { el, record, metrics, button, date, stamp, states, api, refresh } = ui;
  let cursors = [],
    filters = {},
    generation = 0,
    request;
  const filtersForm = selector("timeline-filter");
  function reset() {
    cursors = [];
    filters = {};
    filtersForm.reset();
    generation++;
  }
  filtersForm.onsubmit = (ev) => {
    ev.preventDefault();
    filters = {
      q: selector("phrase").value.trim(),
      topic: selector("topic").value,
      all: selector("global-events").checked,
    };
    cursors = [];
    generation++;
    refresh();
  };
  async function load(sid) {
    const version = generation;
    const query = new URLSearchParams({
      sid: filters.all ? "" : sid,
      q: filters.q || "",
      topic: filters.topic || "",
      size: "30",
    });
    if (cursors.length) query.set("before", cursors.at(-1));
    const data = await api("/api/events?" + query);
    return generation === version ? data : load(sid);
  }
  function row(label, text, cls = "") {
    const box = el("div", null, "service-line");
    box.append(el("span", label), el("b", text, cls));
    return box;
  }
  async function inspect(sid, key) {
    const token = Symbol();
    request = token;
    const detail = await api(
      "/api/execution?" + new URLSearchParams({ sid, run: key }),
    );
    if (request !== token) return;
    const dialog = selector("execution");
    const content = selector("execution-info");
    content.replaceChildren();
    const elapsed = detail.end
      ? Math.max(0, detail.end - detail.start) + " ms"
      : "尚未结束";
    content.append(
      record(
        detail.title,
        date(detail.start) +
          " · " +
          (fromSource[detail.from] || detail.from) +
          " · " +
          (states[detail.status] || detail.status),
        detail.model + " · " + elapsed + " · " + detail.sid,
      ),
    );
    const usage = detail.calls.reduce(
      (a, x) => [a[0] + x.input, a[1] + x.output, a[2] + x.cached],
      [0, 0, 0],
    );
    content.append(
      metrics({
        模型请求: detail.calls.length,
        "输入 tokens": usage[0],
        "输出 tokens": usage[1],
        缓存命中: usage[2],
      }),
    );
    for (const input of detail.inputs)
      content.append(
        record(
          input.extra ? "补充要求" : "原始请求",
          stamp(input.at),
          input.text,
        ),
      );
    if (detail.steps.length) {
      content.append(el("h3", "工具调用"));
      for (const x of detail.steps) {
        content.append(
          row(
            x.name,
            (states[x.status] || "结果未知") +
              (x.elapsed != null ? " · " + x.elapsed + " ms" : ""),
            x.error ? "warning" : "",
          ),
        );
        if (x.error) content.append(el("p", x.error, "warning"));
      }
    }
    if (detail.answer || detail.error)
      content.append(
        record(
          detail.error ? "失败原因" : "回复内容",
          detail.id,
          detail.answer || detail.error,
        ),
      );
    if (detail.related.length) {
      content.append(el("h3", "同一任务的其他轮次"));
      const group = el("div", null, "period");
      for (const item of detail.related)
        group.append(
          button(item.key + " · " + (states[item.state] || item.state), () =>
            inspect(sid, item.key),
          ),
        );
      content.append(group);
    }
    const list = el("ol", null, "trace-stream");
    for (const item of detail.events) {
      const node = el("li");
      node.append(
        el("time", stamp(item.at)),
        el("b", names[item.kind] || item.kind),
        el("p", item.summary),
      );
      list.append(node);
    }
    content.append(el("h3", "时间线"), list);
    if (!dialog.open) dialog.showModal();
    dialog.scrollTop = 0;
  }
  function list(page) {
    const items = page.items.map((event) => {
      const head = names[event.event] || event.event;
      const box = record(
        head,
        date(event.at) + " · " + event.sid,
        event.summary,
      );
      const bar = el("div", null, "trace-actions");
      if (event.run)
        bar.append(button("查看本轮", () => inspect(event.sid, event.run)));
      const detail = el("details");
      detail.dataset.fold = "log-" + event.seq;
      detail.append(
        el("summary", "事件字段"),
        el("pre", JSON.stringify(event.payload, null, 2)),
      );
      bar.append(detail);
      box.append(bar);
      return box;
    });
    if (!items.length)
      items.push(
        record("没有匹配的记录", "检索结果", "试试其他关键词或切换筛选范围。"),
      );
    const bar = el("div", null, "period");
    if (cursors.length)
      bar.append(
        button("上一页", () => {
          cursors.pop();
          generation++;
          refresh();
        }),
      );
    if (page.cursor)
      bar.append(
        button("更早的记录", () => {
          cursors.push(page.cursor);
          generation++;
          refresh();
        }),
      );
    if (cursors.length || page.cursor) items.unshift(bar);
    return items;
  }
  function service(info) {
    const simulated = info.mode === "demo";
    const header = el("div", null, "service-panel");
    header.append(
      el("small", "本次启动  ·  " + date(info.boot)),
      el(
        "h2",
        simulated
          ? "本地模拟通道"
          : info.connection === "connected"
            ? "飞书长连接在线"
            : "等待飞书连接",
      ),
    );
    header.append(
      el(
        "p",
        simulated
          ? "本页记录演示会话的行为。打开真实服务的工作台可核验飞书事件。"
          : "以下只记录实际观察到的事件。若卡片未更新，请检查按钮回调及消息更新权限。",
      ),
    );
    const current = info.checks.filter((x) => x.current).length;
    const progress = el("progress");
    progress.max = info.checks.length;
    progress.value = current;
    progress.setAttribute("aria-label", "本次已观察到的事件数");
    header.append(
      progress,
      el(
        "small",
        "本次已观察到 " + current + " / " + info.checks.length + " 类事件",
      ),
    );
    const nodes = [header];
    const stages = {
      sent: "已发卡",
      clicked: "已点击，等待回答",
      answered: "已收到模型答复回执",
      expired: "已过期",
    };
    for (const [key, label] of Object.entries({
      group: "群内 @",
      private: "私聊",
      topic: "话题内 @",
    })) {
      const stage = info.trials?.[key];
      nodes.push(
        row(
          label + " · 同一会话验收",
          stages[stage] || "待发送 /验收",
          stage === "answered" ? "agreed" : "muted",
        ),
      );
    }
    for (const issue of info.issues) nodes.push(el("p", issue, "warning"));
    const checks = el("section", null, "proof");
    for (const item of info.checks) {
      const text = item.current
        ? "已观察 · " + stamp(item.when)
        : item.when
          ? "历史 · " + date(item.when)
          : "尚未观察到";
      checks.append(row(item.name, text, item.current ? "agreed" : "muted"));
    }
    nodes.push(
      checks,
      el("h3", "队列和模型"),
      metrics({
        并发上限: info.workers,
        执行中: info.active,
        待执行: info.pending,
        待检查: info.dead,
      }),
    );
    for (const item of info.running)
      nodes.push(
        record(
          item.status,
          "运行中 · " + item.sid,
          Math.floor(item.elapsed / 1000) + " 秒",
        ),
      );
    for (const node of info.nodes)
      nodes.push(row(node.name, node.models.join(" · ")));
    nodes.push(row("状态库", (info.disk / 1048576).toFixed(2) + " MB"));
    return nodes;
  }
  return { reset, load, list, service, inspect };
}
