import { z } from "zod";
import { clip } from "./store.js";

const atom = z.union([z.string().max(256), z.number(), z.boolean(), z.null()]);
const test = z.strictObject({
  path: z
    .string()
    .regex(/^[\w-]+(\.[\w-]+){0,7}$/)
    .max(160),
  op: z.enum([
    "eq",
    "neq",
    "has",
    "prefix",
    "gt",
    "gte",
    "lt",
    "lte",
    "exists",
  ]),
  value: atom.optional(),
});
const rule = z.strictObject({
  all: z.array(test).max(12).optional(),
  any: z.array(test).max(12).optional(),
  except: z.array(test).max(12).optional(),
});
export function compile(raw) {
  if (!raw) return null;
  if (typeof raw === "string" && !raw.trim().startsWith("{"))
    return { all: [{ path: "text", op: "has", value: clip(raw, 256) }] };
  let body = raw;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      throw Error("请检查监听条件的 JSON 格式");
    }
  }
  const filter = rule.safeParse(body);
  if (!filter.success)
    throw Error("监听条件只能使用 all、any、except 和受支持的字段操作");
  const items = Object.values(filter.data).flat();
  if (
    !items.length ||
    items.some((x) => x.op !== "exists" && x.value === undefined)
  )
    throw Error("请提供完整的匹配条件");
  return filter.data;
}
function matches(data, filter) {
  let cursor = data;
  for (const segment of filter.path.split(".")) {
    if (
      typeof cursor !== "object" ||
      cursor === null ||
      !Object.hasOwn(cursor, segment)
    )
      return false;
    cursor = cursor[segment];
  }
  const { op, value } = filter;
  if (op === "exists") return true;
  if (op === "eq") return cursor === value;
  if (op === "neq") return cursor !== value;
  if (op === "has")
    return (
      ((typeof cursor === "string" && typeof value === "string") ||
        Array.isArray(cursor)) &&
      cursor.includes(value)
    );
  if (op === "prefix")
    return (
      typeof cursor === "string" &&
      typeof value === "string" &&
      cursor.startsWith(value)
    );
  if (typeof cursor !== "number" || typeof value !== "number") return false;
  if (op === "gt") return cursor > value;
  if (op === "gte") return cursor >= value;
  if (op === "lt") return cursor < value;
  return cursor <= value;
}
export function passes(filter, data) {
  if (!filter) return true;
  if (filter.except?.some((x) => matches(data, x))) return false;
  if (filter.all && !filter.all.every((x) => matches(data, x))) return false;
  if (filter.any?.length && !filter.any.some((x) => matches(data, x)))
    return false;
  return true;
}
