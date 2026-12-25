import { duration, stepList, jobCounts } from "./run-card.js";
import { requirements } from "./decisions.js";
import { clip } from "./store.js";

const plain = (content) => ({ tag: "plain_text", content });
const md = (content) => ({ tag: "markdown", content });
const safe = (s) =>
  clip(s, 320).replace(/[<>]/g, (x) => (x === "<" ? "‹" : "›"));
const fold = (title, text) => ({
  tag: "collapsible_panel",
  expanded: false,
  header: { title: plain(title) },
  elements: [md(text)],
});
function button(label, ref, key, type = "default") {
  return {
    tag: "button",
    text: plain(clip(label, 70)),
    type,
    width: "fill",
    behaviors: [{ type: "callback", value: { ref, key } }],
  };
}
function buttons(list) {
  if (list.length === 1) return list;
  const output = [];
  for (let i = 0; i < list.length; i += 3) {
    output.push({
      tag: "column_set",
      flex_mode: "flow",
      columns: list.slice(i, i + 3).map((x) => ({
        tag: "column",
        width: "weighted",
        weight: 1,
        elements: [x],
      })),
    });
  }
  return output;
}
export function card(title, template, elements, subtitle = "") {
  const data = {
    schema: "2.0",
    config: {
      update_multi: true,
      width_mode: "default",
      summary: { content: clip(title, 80) },
    },
    header: {
      template,
      title: plain(clip(title, 110)),
      ...(subtitle ? { subtitle: plain(clip(subtitle, 120)) } : {}),
    },
    body: { direction: "vertical", vertical_spacing: "8px", elements },
  };
  if (Buffer.byteLength(JSON.stringify(data)) > 28500)
    throw Error("卡片内容超出限制");
  return data;
}
export function note(title, text, color = "blue") {
  return card(title, color, [md(clip(text, 3900))]);
}
const labels = {
  running: ["💭 思考中", "blue"],
  done: ["✅ 已完成", "green"],
  stopped: ["⏹ 已中断", "grey"],
  failed: ["❌ 执行出错", "red"],
  waiting: ["等待确认", "orange"],
  silent: ["已处理", "grey"],
};
const triggers = {
  clock: "⏰ 定时唤醒",
  cron: "🔁 周期任务",
  watch: "👀 监控命中",
  feed: "📡 群订阅",
  reaction: "👍 表情回应",
  callback: "🔘 按钮反馈",
  event: "📡 消息命中",
  hook: "外部事件",
  recover: "恢复执行",
  transfer: "跨会话通知",
  dispatch: "📩 跨会话任务",
  onboard: "入群",
  browser: "浏览器已交还",
  retry: "重试",
  api: "外部请求",
  analysis: "并行分析完成",
};
export function progress(
  run,
  active = [],
  panel = { view: "default", steps: [] },
) {
  const [label] = labels[run.state];
  const elapsed = duration((run.end || Date.now()) - run.start);
  const { steps, view, text, saved } = panel;
  const running = run.state === "running";
  const failures =
    steps.filter((x) => x.status === "失败").length +
    (run.childErrors || []).length;
  const title = [
    triggers[run.source],
    run.mainStopped && running ? "⏹ 主任务已中断" : label,
    run.activeChildren ? "👾 " + run.activeChildren + " 个子任务" : "",
    failures ? "❌ " + failures + " 次失败" : "",
    jobCounts(active),
  ]
    .filter(Boolean)
    .join(" · ");
  const lines = [];
  const summary = [
    safe(clip(run.title, 140)),
    [
      run.model,
      run.effort === "auto" ? "" : run.effort,
      elapsed,
      run.tokens ? run.tokens + " tokens" : "",
    ]
      .filter(Boolean)
      .join(" · "),
    running && run.status && safe(run.status),
    running && run.draft && safe(run.draft),
    steps.length
      ? stepList(steps)
      : run.steps
          .slice(-12)
          .reverse()
          .map((x) => "- " + safe(clip(x, 90)))
          .join("\n"),
  ]
    .filter(Boolean)
    .join("\n");
  const caption = steps.length
    ? "🔧 " + steps.length + " · " + steps.at(-1).label
    : "执行记录 · " + elapsed;
  const record = fold(clip(caption, 64), summary);
  if (run.error) lines.push(md(safe(run.error)));
  if (running && run.status?.includes("重试")) lines.push(md(safe(run.status)));
  for (const child of run.children || [])
    if (child.active)
      lines.push(
        fold(
          "分析中 · " + safe(clip(child.question, 54)),
          child.status || "准备中",
        ),
      );
  for (const failed of run.childErrors || [])
    lines.push(
      fold("分支出错 · " + safe(clip(failed.question, 54)), safe(failed.error)),
    );
  if (active.length)
    lines.push(
      fold(
        "后台任务",
        active
          .slice(0, 8)
          .map((a) => "- " + safe(clip(a.prompt, 64)))
          .join("\n"),
      ),
    );
  if (text) {
    lines.push({ tag: "hr" }, md(text));
    if (view === "handover") {
      if (saved)
        lines.push(md("已存入当前会话的知识库 · `/wiki " + saved + "`"));
      else
        lines.push(
          button(
            "保存到当前会话知识库",
            run.id,
            "save-handover",
            "primary_filled",
          ),
        );
    }
  }
  const actions = [
    view === "details"
      ? button("返回", run.id, "close-view")
      : button("详情", run.id, "details"),
  ];
  if (!running)
    actions.push(
      view === "handover"
        ? button("返回", run.id, "close-view")
        : button("交接", run.id, "handover"),
    );
  if (running) {
    actions.push(
      button(
        run.activeChildren ? "全部中断" : "中止",
        run.id,
        "stop",
        "danger",
      ),
    );
    if (run.activeChildren)
      actions.push(
        run.mainStopped
          ? button("中断子任务", run.id, "children")
          : button("中断主任务", run.id, "main"),
      );
  }
  if (!run.dispatch && ["failed", "stopped"].includes(run.state))
    actions.push(
      button(
        run.state === "failed" ? "重试" : "恢复",
        run.id,
        "resume",
        "primary_filled",
      ),
    );
  const row = {
    tag: "column_set",
    flex_mode: "flow",
    columns: [
      record,
      { ...md("**" + title + "**"), text_size: "notation" },
      ...actions.map(({ width, ...x }) => ({ ...x, size: "small" })),
    ].map((x, i) => ({
      tag: "column",
      ...(i ? { width: "auto" } : { width: "weighted", weight: 1 }),
      vertical_align: "top",
      elements: [x],
    })),
  };
  const result = card(title, "grey", [row, ...lines]);
  delete result.header;
  Object.assign(result.body, {
    vertical_spacing: "4px",
    padding: "8px 12px 8px 12px",
  });
  return result;
}
export function modelPicker(session, models) {
  const all = session.models || models;
  const page =
    session.page ?? Math.max(0, Math.floor(all.indexOf(session.model) / 12));
  const choices = all
    .slice(page * 12, page * 12 + 12)
    .map((m, i) =>
      button(
        m,
        session.id,
        "model:" + (page * 12 + i),
        m === session.model ? "primary_filled" : "default",
      ),
    );
  const levels = ["auto", "low", "medium", "high"].map((x) =>
    button(
      { auto: "自动", low: "低", medium: "中", high: "高" }[x],
      session.id,
      "effort:" + x,
      x === session.effort ? "primary_filled" : "default",
    ),
  );
  return card(
    session.personalFor ? "个人模型与思考强度" : "模型与思考强度",
    "blue",
    [
      md("当前模型 **" + safe(session.model) + "**"),
      ...buttons(choices),
      ...(all.length > 12
        ? buttons([
            ...(page
              ? [button("上一页", session.id, "page:" + (page - 1))]
              : []),
            ...((page + 1) * 12 < all.length
              ? [button("下一页", session.id, "page:" + (page + 1))]
              : []),
          ])
        : []),
      { tag: "hr" },
      md("思考强度"),
      ...buttons(levels),
    ],
    "修改从下一轮开始生效",
  );
}
function workCard(p) {
  const statuses = {
    pending: "等待执行",
    running: "执行中",
    complete: "已完成",
    failed: "失败",
    cancelled: "已取消",
  };
  const done = p.entries.filter((x) => x.state === "complete").length;
  const failed = p.entries.filter((x) => x.state === "failed").length;
  const stopped = p.entries.filter((x) => x.state === "cancelled").length;
  const total = p.entries.length;
  const pending = total - done - failed - stopped;
  const title =
    p.phase === "cancelled"
      ? "后台分析已取消"
      : pending
        ? "后台分析 · " + pending + " 项待完成"
        : failed
          ? "后台分析 · 有失败项"
          : "后台分析已结束";
  const color =
    p.phase === "cancelled"
      ? "grey"
      : failed
        ? "orange"
        : pending
          ? "blue"
          : "green";
  const body = [
    md("**" + safe(p.question) + "**"),
    md(
      "已完成 " +
        done +
        " / " +
        total +
        (failed ? "　失败 " + failed : "") +
        (stopped ? "　取消 " + stopped : ""),
    ),
  ];
  const branch = p.entries.find((x) => x.id === p.selected);
  if (branch) {
    body.push(
      { tag: "hr" },
      md("**" + safe(branch.title) + "**"),
      md(
        safe(branch.status) +
          "　" +
          (branch.start
            ? duration((branch.end || Date.now()) - branch.start) + " · "
            : "") +
          branch.tokens +
          " tokens",
      ),
    );
    if (branch.excerpt) body.push(md(safe(branch.excerpt)));
    const buttonsForBranch = [button("返回任务列表", p.id, "all-tasks")];
    if (["pending", "running"].includes(branch.state)) {
      body.push(md("补充要求　`/tasks update " + branch.id + " 新要求`"));
      buttonsForBranch.push(
        button("中止这项", p.id, "stop-task:" + branch.id, "danger"),
      );
    }
    body.push(...buttons(buttonsForBranch));
  } else {
    body.push(
      md(
        p.entries
          .map(
            (x, i) =>
              String(i + 1) +
              ". " +
              safe(x.title) +
              "　" +
              statuses[x.state] +
              (x.adjustments ? " · 已补充 " + x.adjustments + " 次" : ""),
          )
          .join("\n"),
      ),
    );
    body.push(
      ...buttons(
        p.entries.map((x, i) =>
          button("查看 " + (i + 1), p.id, "inspect-task:" + x.id),
        ),
      ),
    );
    if (pending) body.push(button("中止整批", p.id, "stop-batch", "danger"));
  }
  if (!pending && failed && p.phase !== "cancelled")
    body.push(md("只重跑失败项　`/tasks retry " + p.batch + "`"));
  body.push(md("查看完整结果　`/tasks " + p.batch + "`"));
  return card(title, color, body);
}
export function ballot(p) {
  if (p.kind === "browser")
    return card(
      p.state === "done" ? "已交还控制" : "请接管浏览器",
      p.state === "done" ? "green" : "orange",
      p.state === "done"
        ? [md("已通知助手继续任务。")]
        : [
            md(
              "在本机工作台打开「接管浏览器」，完成操作后交还控制。请勿在飞书里发送账号密码或验证码。",
            ),
            button(
              "已完成，交还控制",
              p.id,
              "release-browser",
              "primary_filled",
            ),
          ],
    );
  if (p.kind === "quick" || p.kind === "mark") {
    const done = p.state === "done";
    const rows = buttons(
      p.options.map((label, n) => {
        const b = button(
          label,
          p.id,
          "vote:" + n,
          n === p.selected ? "primary_filled" : "default",
        );
        if (done) {
          b.disabled = true;
          delete b.behaviors;
        }
        return b;
      }),
    );
    if (p.actor)
      rows.push(
        md(
          "<at id=" +
            p.actor +
            "></at> 已选择 **" +
            safe(p.options[p.selected]) +
            "**",
        ),
      );
    if (p.recent?.length)
      rows.push(
        md(
          p.recent
            .map((x) => {
              const person = "<at id=" + x.who + "></at>";
              return x.response
                ? safe(x.response).replaceAll("{name}", person)
                : person + " · " + safe(x.label || x.option);
            })
            .join("\n"),
        ),
      );
    return card(p.question, done ? "green" : "blue", rows);
  }
  if (p.kind === "board") return workCard(p);
  if (p.kind === "dispatch") {
    const state = {
      preview: ["确认跨会话任务", "orange"],
      declined: ["已取消发送", "grey"],
      queued: ["已排队", "blue"],
      complete: ["目标会话已处理", "green"],
      failed: ["处理失败", "red"],
      expired: ["任务已失效", "grey"],
    }[p.phase];
    const body = [
      md("目标　" + safe(p.label)),
      md("会话编号　`" + safe(p.destination) + "`"),
      { tag: "div", text: plain("任务　" + p.question) },
    ];
    if (p.phase === "preview")
      body.push(
        md(
          "确认后将使用目标会话的上下文和模型，答复保留在目标会话。15 分钟内有效。",
        ),
        ...buttons([
          button("确认投递", p.id, "dispatch", "primary_filled"),
          button("取消", p.id, "dismiss"),
        ]),
      );
    else if (p.phase === "complete")
      body.push(md("请到目标会话查看结果。为保护资料，答复不会回传。"));
    else if (["failed", "expired"].includes(p.phase))
      body.push(md("请先核实会话权限和原任务状态，需要时重新发起。"));
    return card(...state, body);
  }
  if (p.kind === "account" || p.kind === "usage") return accountCard(p);
  const done = p.state === "done";
  if (p.kind === "rating" && p.mode === "once") {
    const pieces = [md(safe(p.question))];
    if (done) {
      const record = p.recent[0];
      pieces.push(
        md(
          "<at id=" +
            record.who +
            "></at> 选择了 **" +
            safe(record.option) +
            "**",
        ),
      );
    } else {
      const options = p.options.map((label, i) =>
        button(label, p.id, "vote:" + i),
      );
      pieces.push(
        ...buttons(options.slice(0, 2)),
        ...buttons(options.slice(2)),
      );
    }
    return card(
      done ? "感谢反馈" : "这次结论对你有帮助吗？",
      done ? "green" : "grey",
      pieces,
      p.category,
    );
  }
  if (p.kind === "sop") {
    const name =
      {
        published: "手册已发布",
        declined: "手册已退回",
        stale: "版本已更新，请重新提交",
      }[p.result] || "手册待审阅";
    const pieces = [
      md("**" + safe(p.question) + "**"),
      md("审阅人 <at id=" + p.reviewer + "></at>　当前版本 v" + p.version),
      { tag: "hr" },
      md(safe(p.body)),
      md("查看全文 `/sop get " + p.draft + "`"),
    ];
    if (!done)
      pieces.push(
        ...buttons(
          p.options.map((label, n) =>
            button(
              label,
              p.id,
              "vote:" + n,
              n === 0 ? "primary_filled" : "default",
            ),
          ),
        ),
      );
    return card(
      name,
      p.result === "published" ? "green" : done ? "orange" : "blue",
      pieces,
    );
  }
  if (p.kind === "clarify") {
    const pieces = [
      md("**原文**　" + safe(p.before)),
      md("**" + safe(p.question) + "**"),
      { tag: "hr" },
    ];
    for (const [n, option] of p.options.entries()) {
      pieces.push(md(String.fromCharCode(65 + n) + "　" + safe(option)));
      if (!done)
        pieces.push(
          button(
            p.choice === n
              ? "已选 " + String.fromCharCode(65 + n)
              : "选择 " + String.fromCharCode(65 + n),
            p.id,
            "vote:" + n,
            p.choice === n ? "primary_filled" : "default",
          ),
        );
    }
    if (p.choice != null)
      pieces.push(
        md(
          "当前决定　" +
            safe(p.options[p.choice]) +
            "\n" +
            (done
              ? "已合并到需求"
              : "预览请发送 `/story preview " + p.story + "`"),
        ),
      );
    return card(
      done ? "需求已合并" : "需求澄清",
      done ? "green" : "blue",
      pieces,
    );
  }
  const body = [md(safe(p.question))];
  if (p.kind === "ack") {
    for (const who of p.people) {
      const actor = p.votes[who];
      const row = [
        md(
          "<at id=" +
            who +
            "></at>" +
            (actor && actor !== who
              ? " · 由 <at id=" + actor + "></at> 代确认"
              : ""),
        ),
      ];
      if (actor || done) row.push(md(actor ? "✅ 已确认" : "未确认"));
      else {
        row.push({
          ...button(
            p.people.length === 1 ? "我已确认" : "点击确认",
            p.id,
            "ack:" + who,
            "primary_filled",
          ),
          size: "small",
        });
        if (p.proxy)
          row.push({
            ...button("代确认", p.id, "proxy:" + who),
            size: "small",
            confirm: {
              title: plain("代确认"),
              text: plain("请确认已获该成员授权，卡片会显示代确认人。"),
            },
          });
      }
      body.push({
        tag: "column_set",
        flex_mode: "flow",
        columns: row.map((x, i) => ({
          tag: "column",
          width: "weighted",
          weight: i ? 1 : 2,
          vertical_align: "center",
          elements: [x],
        })),
      });
    }
    const meter = requirements(p);
    body.push(
      { tag: "hr" },
      md(
        "已确认 " +
          meter.collected +
          " / " +
          p.people.length +
          " · " +
          (p.threshold === "any"
            ? "任一人确认即可"
            : meter.count === p.people.length
              ? "需全部确认"
              : "需至少 " + meter.count + " 人确认") +
          "\n编号 `" +
          p.id +
          "`",
      ),
    );
  } else {
    if (!done)
      body.push(
        ...buttons(
          p.options.map((label, i) =>
            button(
              label,
              p.id,
              "vote:" + i,
              i === 0 ? "primary_filled" : "default",
            ),
          ),
        ),
      );
    const items = Object.values(p.votes);
    if (items.length)
      body.push(
        md(
          p.options
            .map(
              (o, i) =>
                safe(o) +
                "  **" +
                (p.tally?.[i] ?? items.filter((x) => x === i).length) +
                "**",
            )
            .join("　"),
        ),
      );
  }
  if (p.recent?.some((r) => r.response))
    body.push(
      { tag: "hr" },
      md(
        p.recent
          .map((r) =>
            safe(r.response || "{name} 选择了 " + r.option).replaceAll(
              "{name}",
              "<at id=" + r.who + "></at>",
            ),
          )
          .join("\n"),
      ),
    );
  return card(
    done
      ? p.kind === "ack"
        ? "确认已完成"
        : "已收到选择"
      : p.kind === "ack"
        ? "请确认"
        : p.kind === "rating"
          ? "这次回答解决了你的问题吗？"
          : "请选择",
    done ? "green" : p.kind === "rating" ? "grey" : "blue",
    body,
  );
}
export function welcome() {
  return card("工头已就位", "blue", [
    md("在群里 **@我** 提问，或在话题里继续讨论。我会在原处更新进度。"),
    fold(
      "可以这样试",
      "- 总结最近的讨论，列出负责人和待办\n- 15 分钟后提醒我看结果\n- 帮我比较两个方案的风险",
    ),
    md("发送 `/help` 查看指令，`/usage` 查看用量。"),
  ]);
}

function accountCard(p) {
  const a = p.account;
  const act = (name, label, accent = false) =>
    button(
      label,
      p.id,
      "account:" + p.revision + ":" + name,
      accent ? "primary_filled" : "default",
    );
  const lead = md(
    "**" +
      safe(a.model) +
      "** · " +
      a.source +
      (a.sponsored ? " · 正在赞助本会话" : a.inherited ? " · 沿用群赞助" : ""),
  );
  if (p.kind === "usage") {
    const info = a.usage;
    const pieces = [
      lead,
      { tag: "hr" },
      md(
        "**" +
          info.total.toLocaleString() +
          " tokens**\n输入 " +
          info.input +
          " · 输出 " +
          info.output +
          " · 缓存 " +
          info.cached,
      ),
      md(
        "个人承担 **" +
          a.paid.toLocaleString() +
          "** · 其中为他人承担 " +
          a.sponsoredTokens.toLocaleString(),
      ),
    ];
    if (a.limit)
      pieces.push(
        md(
          "本月个人额度消耗 " +
            a.monthUsage.toLocaleString() +
            " / " +
            a.limit.toLocaleString(),
        ),
      );
    if (a.models.length)
      pieces.push(
        fold(
          "按模型查看",
          a.models
            .map(
              (x) =>
                safe(x.model) +
                " · " +
                x.tokens.toLocaleString() +
                (x.price == null ? "" : " · 估算 " + x.price.toFixed(4)),
            )
            .join("\n"),
        ),
      );
    pieces.push(
      ...buttons([
        act("today", "今天", a.range === "today"),
        act("7d", "近七天", a.range === "7d"),
        act("period", "本月", a.range === "period"),
      ]),
      ...buttons([
        act("all", "全部记录", a.range === "all"),
        act("reload", "刷新"),
      ]),
    );
    return card(
      "我的用量 · " + a.period,
      "blue",
      pieces,
      "按请求人统计，所有来源合计",
    );
  }
  if (p.confirm)
    return card("确认赞助本会话", "orange", [
      lead,
      md(
        "确认后，本会话所有成员的后续模型请求将消耗你的个人额度。发送 `/sponsor off` 可以解除赞助。",
      ),
      ...buttons([act("accept", "确认赞助", true), act("reload", "暂不赞助")]),
    ]);
  const actions = [act("reload", "刷新状态")];
  const body = [
    lead,
    md(
      "个人密钥 · " +
        (a.connected ? "已绑定" : "未绑定") +
        "\n个人偏好 · " +
        (a.personal ? "使用个人额度" : "使用团队额度"),
    ),
  ];
  if (a.connected) {
    if (!a.personal) actions.unshift(act("personal", "启用个人额度", true));
    else if (!a.enforced) actions.unshift(act("team", "切回团队额度"));
    if (a.canSponsor) actions.push(act("sponsor", "赞助本会话"));
  } else
    body.push(
      md(
        "先在主机配置个人密钥引用，再发送 `/agentplan bind`。请勿将密钥发到聊天。",
      ),
    );
  if (a.sponsored) actions.push(act("release", "解除赞助"));
  if (a.enforced) body.push(md("管理员要求使用个人额度。"));
  body.push(...buttons(actions));
  return card("模型额度", "blue", body, "仅发起人可以修改自己的设置");
}
