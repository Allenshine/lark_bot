import { hash } from "./store.js";

// Resolve all replacements against the same revision. Each source range must be unique.
export function planParagraphs(blocks, edits) {
  const ranges = new Map(),
    conflicts = [],
    unchanged = [];
  let index = 0;
  for (const { before, after } of edits) {
    if (!before || !after || /[\r\n]/.test(before + after))
      throw Error("请一次修改一段中的连续文字");
    const hits = [];
    for (const [n, block] of blocks.entries()) {
      let pos = block.text.indexOf(before);
      if (pos < 0) continue;
      hits.push([n, pos]);
      if (block.text.indexOf(before, pos + 1) !== -1) hits.push([n, pos + 1]);
    }
    if (
      !hits.length &&
      blocks.filter((b) => b.text.includes(after)).length === 1
    ) {
      unchanged.push(index++);
      continue;
    }
    if (hits.length !== 1) {
      conflicts.push({
        index: index++,
        before,
        reason: hits.length ? "找到多处相同文字" : "原文已发生变化",
      });
      continue;
    }
    const [[n, from]] = hits;
    const to = from + before.length;
    const list = ranges.get(n) || [];
    if (list.some((other) => other.from < to && other.to > from)) {
      conflicts.push({ index: index++, before, reason: "与其他修改重叠" });
      continue;
    }
    list.push({ from, to, after, index: index++ });
    ranges.set(n, list);
  }
  const changes = [];
  const result = blocks.map((block, i) => {
    const list = ranges.get(i);
    if (!list) return block;
    let text = block.text;
    for (const change of list.sort((a, b) => b.from - a.from)) {
      text = text.slice(0, change.from) + change.after + text.slice(change.to);
    }
    if (text !== block.text)
      changes.push({
        id: block.id,
        from: block.text,
        to: text,
        replacements: list,
      });
    return { ...block, text };
  });
  return { result, changes, unchanged, conflicts };
}

function sliceElements(elements, start, end) {
  let offset = 0;
  const output = [];
  for (const elem of elements) {
    const txt = elem.text_run.content;
    const from = Math.max(0, start - offset);
    const to = Math.min(end - offset, txt.length);
    if (from < to)
      output.push({
        text_run: { ...elem.text_run, content: txt.slice(from, to) },
      });
    offset += txt.length;
  }
  return output;
}

export function updateRuns(elements, replacements) {
  if (!elements.every((e) => typeof e.text_run?.content === "string"))
    throw Error("复杂图文块不能自动替换，请在文档中修改");
  let at = 0;
  const output = [];
  for (const r of [...replacements].sort((a, b) => a.from - b.from)) {
    output.push(...sliceElements(elements, at, r.from));
    const affected = sliceElements(elements, r.from, r.to);
    if (
      !affected.length ||
      affected.some(
        (e) =>
          e.text_run.text_element_style?.link ||
          e.text_run.text_element_style?.comment_ids?.length,
      )
    )
      throw Error("原文包含链接或评论，请手动合并");
    const styles = new Set(
      affected.map((e) => JSON.stringify(e.text_run.text_element_style || {})),
    );
    if (styles.size > 1) throw Error("修改跨越多种文字样式，请拆分为多次修改");
    output.push({ text_run: { ...affected[0].text_run, content: r.after } });
    at = r.to;
  }
  output.push(...sliceElements(elements, at, Infinity));
  return output;
}

export function parseBlock(block) {
  const field = Object.keys(block).find((key) =>
    /^(text|heading[1-9]|bullet|ordered|quote|todo)$/.test(key),
  );
  const elements = block[field]?.elements;
  if (!elements?.length || !elements.every((x) => x.text_run)) return null;
  return {
    id: block.block_id,
    text: elements.map((x) => x.text_run.content).join(""),
    elements,
  };
}

export function previewRevision(story, source) {
  const open = story.questions.filter((q) => q.choice == null);
  const choices = story.questions.filter(
    (q) => q.choice != null && q.options[q.choice] !== q.before,
  );
  const edits = choices.map((q) => ({
    before: q.before,
    after: q.options[q.choice],
  }));
  const plan = planParagraphs(source.blocks, edits);
  const digest = hash(
    JSON.stringify([
      story.id,
      story.version,
      source.revision,
      source.blocks.map((x) => [x.id, x.text]),
      edits,
    ]),
  ).slice(0, 16);
  return { ...plan, digest, open: open.length, revision: source.revision };
}
