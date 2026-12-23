import { formatTime } from "./jobs.js";
import { hash } from "./store.js";

export function numeral(input) {
  if (/^\d+$/.test(input)) return Number(input);
  const digits = "零一二三四五六七八九";
  const text = input.replaceAll("两", "二");
  if (text.length === 1 && digits.includes(text)) return digits.indexOf(text);
  const pair = /^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/.exec(text);
  if (!pair) return NaN;
  return (
    (pair[1] ? digits.indexOf(pair[1]) : 1) * 10 +
    (pair[2] ? digits.indexOf(pair[2]) : 0)
  );
}

function localParts(t, zone) {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  return Object.fromEntries(
    formatter
      .formatToParts(t)
      .filter((v) => v.type !== "literal")
      .map((v) => [v.type, Number(v.value)]),
  );
}
function localInstant(start, delta, hour, minute, zone) {
  const { year, month, day } = localParts(start, zone);
  const wall = Date.UTC(year, month - 1, day + delta, hour, minute);
  let real = wall;
  for (let i = 0; i < 4; i++) {
    const v = localParts(real, zone);
    const drift = wall - Date.UTC(v.year, v.month - 1, v.day, v.hour, v.minute);
    if (!drift) return real;
    real += drift;
  }
  throw Error("所选本地时间不存在，请指定其他时间");
}

export function parseReminder(text, start, zone) {
  if (text.length > 500 || text.includes("\n")) return;
  const request = text.trim().replace(/^(?:麻烦|请)?(?:你)?(?:帮我)?\s*/, "");
  const relative =
    /^([零一二两三四五六七八九十\d]+)\s*(秒钟?|分钟|小时|天)(?:以|之)?后\s*提醒我[，,：:\s]*(.+)$/.exec(
      request,
    );
  if (relative) {
    const n = numeral(relative[1]);
    if (!Number.isSafeInteger(n) || n < 1)
      throw Error("请使用大于零的时间间隔");
    return {
      kind: "clock",
      delay: String(n) + relative[2].replace("秒钟", "秒"),
      prompt: relative[3],
    };
  }
  const fixed =
    /^(今天|明天|后天|每天|每个工作日|工作日|每周[一二三四五六日天])?\s*(凌晨|早上|上午|中午|下午|晚上)?([零一二两三四五六七八九十\d]{1,3})(?:[点时](半|[零一二两三四五六七八九十\d]{1,3}分?)?|[:：](\d{2}))\s*提醒我[，,：:\s]*(.+)$/.exec(
      request,
    );
  if (!fixed) return;
  const [, day, period, h, m, clock, prompt] = fixed;
  let hour = numeral(h);
  const minute = clock
    ? +clock
    : m === "半"
      ? 30
      : m
        ? numeral(m.replace(/分$/, ""))
        : 0;
  if (
    !Number.isInteger(hour) ||
    !Number.isInteger(minute) ||
    hour > 23 ||
    minute > 59
  )
    throw Error("请检查小时与分钟");
  if (["下午", "晚上", "中午"].includes(period) && hour < 12) hour += 12;
  if (["凌晨", "上午"].includes(period) && hour === 12) hour = 0;
  if (day?.includes("工作日") || day?.startsWith("每")) {
    const weekday = day.includes("工作日")
      ? "1-5"
      : day.startsWith("每周")
        ? String("日一二三四五六".indexOf(day.at(-1).replace("天", "日")))
        : "*";
    return {
      kind: "cron",
      cron: [minute, hour, "*", "*", weekday].join(" "),
      prompt,
    };
  }
  let t = localInstant(
    start,
    day === "后天" ? 2 : day === "明天" ? 1 : 0,
    hour,
    minute,
    zone,
  );
  if (!day && t <= start) t = localInstant(start, 1, hour, minute, zone);
  if (t <= start) throw Error("指定的时间已经过去，请重新指定");
  return { kind: "clock", at: new Date(t).toISOString(), prompt };
}

export function reminderAnswer(engine, input, run) {
  if (input.directReminder && ["clock", "cron"].includes(run.provenance))
    return "⏰ 提醒你，" + input.text;
  if (
    !["chat", "api"].includes(run.provenance) ||
    input.files?.length ||
    input.parent
  )
    return;
  const request = parseReminder(
    input.text,
    input.time || Date.now(),
    engine.config.TIME_ZONE,
  );
  if (!request) return;
  const id = hash("remind/" + (input.deliveryKey || input.key)).slice(0, 16);
  let job = engine.db.get("job", id);
  if (!job)
    job = engine.jobs.create(run, request.kind, request.prompt, {
      ...request,
      direct: true,
      id,
    });
  const when = formatTime(job.due, engine.config.TIME_ZONE);
  return (
    (job.kind === "clock" ? "已设好一次提醒。" : "已设好周期提醒。下次将在 ") +
    when +
    " 提醒你" +
    job.prompt +
    "。\n\n取消请发送 `/cancel " +
    id +
    "`"
  );
}
