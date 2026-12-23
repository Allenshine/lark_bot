const get = (id) => document.getElementById(id);
const kinds = {
  sop: "流程",
  skill: "手册",
  note: "笔记",
  source: "同步来源",
  doc: "文档",
};
export function createReader({
  el,
  button,
  record,
  api,
  date,
  notify,
  reload,
}) {
  const form = get("knowledge-filter");
  const current = get("knowledge-query");
  const dialog = get("reader");
  let query = "",
    sequence = 0;
  form.onsubmit = (ev) => {
    ev.preventDefault();
    query = current.value.trim();
    sequence++;
    reload();
  };
  form.onreset = () => {
    query = "";
    sequence++;
    reload();
  };
  function reset() {
    current.value = "";
    query = "";
    sequence++;
    if (dialog.open) dialog.close();
  }
  async function search(sid) {
    if (!query) return null;
    const gen = sequence;
    const result = await api(
      "/api/search?" + new URLSearchParams({ sid, q: query }),
    );
    return gen === sequence ? result : search(sid);
  }
  function comparison(data) {
    const view = el("div", null, "revision-diff");
    view.append(
      el(
        "p",
        "v" +
          data.from +
          " → v" +
          data.to +
          " · 新增 " +
          data.added +
          " 行，删除 " +
          data.removed +
          " 行",
      ),
    );
    if (!data.lines.length) view.append(el("p", "两个版本的正文相同。"));
    if (data.coarse) view.append(el("p", "大段替换按区间显示。", "muted"));
    if (data.truncated)
      view.append(el("p", "内容过长，已省略部分行。", "warning"));
    for (const line of data.lines) {
      const item = el("div", null, "change-" + line.action);
      item.append(
        el("span", (line.action === "add" ? "+" : "−") + line.line),
        el("span", line.text),
      );
      view.append(item);
    }
    return view;
  }
  function textView(doc, line) {
    const view = el("div", null, "page-text");
    const lines = doc.text.split(/\r?\n/);
    if (line && line > 1 && line <= lines.length) {
      const focus = el("mark", lines[line - 1]);
      view.append(
        document.createTextNode(lines.slice(0, line - 1).join("\n") + "\n"),
        focus,
        document.createTextNode("\n" + lines.slice(line).join("\n")),
      );
      requestAnimationFrame(() => focus.scrollIntoView({ block: "center" }));
    } else view.textContent = doc.text;
    return view;
  }
  async function open(sid, key, version, line) {
    const serial = ++sequence;
    const params = new URLSearchParams({ sid, key });
    const page = (v) => api("/api/page?" + params + "&version=" + v);
    const [doc, items] = await Promise.all([
      page(version),
      api("/api/revisions?" + params),
    ]);
    if (serial !== sequence) return;
    get("reader-title").textContent = doc.name;
    const box = get("reader-content"),
      controls = el("div", null, "reader-tools");
    const selector = el("select");
    selector.setAttribute("aria-label", "查看版本");
    for (const row of items)
      selector.append(
        new Option(
          "v" + row.version + " · " + date(row.updated),
          row.version,
          false,
          row.version === doc.version,
        ),
      );
    const body = el("div");
    const swap = (node) => body.replaceChildren(node);
    swap(textView(doc, line));
    let action = 0;
    const load = async () => {
      const id = ++action;
      const item = await page(selector.value);
      if (action === id) swap(textView(item));
    };
    selector.onchange = () => load().catch((err) => notify(err.message));
    controls.append(selector, button("查看正文", load));
    if (items.length > 1) {
      const compare = button("与上一版对比", async () => {
        const index = selector.selectedIndex;
        if (!items[index + 1]) {
          swap(el("p", "没有更早的版本。"));
          return;
        }
        const id = ++action;
        const data = await api(
          "/api/diff?" +
            params +
            "&from=" +
            items[index + 1].version +
            "&to=" +
            items[index].version,
        );
        if (action === id) swap(comparison(data));
      });
      controls.append(compare);
    }
    controls.append(
      button("复制阅读命令", async () => {
        await navigator.clipboard.writeText(
          "/wiki " + key + " " + selector.value,
        );
        notify("已复制本版本的阅读命令");
      }),
    );
    box.replaceChildren(controls, body);
    if (!dialog.open) dialog.showModal();
    dialog.scrollTop = 0;
  }
  function preview(sid, p) {
    const source = p.shared ? "本群共享" : kinds[p.kind] || p.kind;
    const extra = p.line
      ? "第 " + p.line + " 行" + (p.heading ? " · " + p.heading : "")
      : date(p.updated);
    const box = record(
      p.name || p.title,
      source + " · v" + p.version + " · " + extra,
      p.preview || p.excerpt,
    );
    box.append(
      button(p.line ? "定位原文" : "阅读全文", () =>
        open(sid || p.sid, p.key, p.version, p.line),
      ),
    );
    return box;
  }
  function results(sid, items) {
    if (!items.length)
      return [
        record(
          "当前会话没有命中",
          "搜索结果",
          "换一个关键词，或点击重置返回资料列表。",
        ),
      ];
    return [
      el(
        "p",
        "找到 " + items.length + " 篇相关资料，按相关性展示前 24 篇。",
        "muted",
      ),
      ...items.map((p) => preview(sid, p)),
    ];
  }
  return { reset, search, preview, results };
}
