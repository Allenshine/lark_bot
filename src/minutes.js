const dateWords =
  /周[一二三四五六日天]|星期[一二三四五六日天]|[今明昨后]天|\d{1,4}[-\/.]\d{1,2}(?:[-\/.]\d{1,2})?|\d+月\d+日?|\d{1,2}[:：]\d{2}|[一二三四五六七八九十\d]+点(?:半)?/g;
export function inlineNotes(messages) {
  const last = messages.at(-1);
  if (last?.role !== "user") return;
  let data;
  try {
    data = JSON.parse(last.content);
  } catch {
    return;
  }
  if (
    data.quotes?.length ||
    data.attachments?.length ||
    data.material ||
    !data.request
  )
    return;
  const match = /^([^。\n：:]{1,90})[。\n：:]\s*([\s\S]{12,5000})$/.exec(
    data.request,
  );
  if (
    !match ||
    !/(?:总结|整理|概括|提取|汇总|纪要)/.test(match[1]) ||
    !/(?:会议|讨论|待办|计划|安排|时间|负责人|责任人)/.test(match[1])
  )
    return;
  if (/英文|翻译|改写|分析|扩写|编写|推断|建议/.test(match[1])) return;
  const source = match[2].trim();
  const dates = new Set(source.match(dateWords));
  if (!dates.size) return;
  return { source, dates };
}
export function verifyDates(notes, answer) {
  if (!notes || !answer) return answer;
  const present = new Set(answer.match(dateWords));
  const changed =
    present.size !== notes.dates.size ||
    [...notes.dates].some((d) => !present.has(d));
  const original = notes.source
    .split(/[。；;\n]+/)
    .flatMap((s) =>
      s.split(
        /[，,](?=[^，,]{0,18}(?:周[一二三四五六日天]|星期[一二三四五六日天]|[今明昨后]天|\d+月|\d+[:：]))/,
      ),
    )
    .map((x) => x.trim())
    .filter(Boolean);
  const mismatch = original.some((s) => {
    const when = s.match(dateWords)?.[0];
    if (!when) return false;
    const pre = s
      .split(when)[0]
      .trim()
      .replace(/^(由|请|安排|让)/, "");
    if (!/^[\p{Script=Han}A-Za-z]{2,5}$/u.test(pre)) return false;
    return !answer
      .split(/[\n。；]/)
      .some((line) => line.includes(pre) && line.includes(when));
  });
  if (!changed && !mismatch) return answer;
  const focus = original.filter(
    (s) =>
      s.match(dateWords) ||
      /待办|要求|负责|完成|之后|通过|前提|阻塞|才能|再|风险|确认/.test(s),
  );
  return (
    "**按原文整理的时间和待办**\n\n" +
    (focus.length ? focus : original)
      .map((s) => "- " + s.replaceAll("<", "‹").replaceAll(">", "›"))
      .join("\n")
  );
}
