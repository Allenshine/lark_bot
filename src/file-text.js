import { Worker } from "node:worker_threads";
import { clip } from "./store.js";
const office = /\.(?:docx|xlsx|pptx|pdf)$/i;
const plain =
  /\.(?:md|txt|csv|tsv|json|js|ts|py|log|mdx|jsonl|xml|yaml|toml|sql|go|java|jsx|tsx|rs|yml|srt|vtt|html|css)$/i;
export function readable(name) {
  return office.test(name) || plain.test(name);
}

export async function documentText(name, bytes) {
  if (!readable(name)) throw Error("此类文件没有文本预览");
  if (!bytes.length) return "";
  if (bytes.length > 12 * 1024 * 1024) throw Error("单文件超过 12 MB");
  if (plain.test(name)) {
    if (bytes.includes(0)) throw Error("文本含二进制数据");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  }
  const result = Promise.withResolvers();
  const worker = new Worker(new URL("./file-worker.js", import.meta.url), {
    env: {},
    execArgv: [],
    workerData: { kind: name.split(".").at(-1).toLowerCase(), bytes },
    resourceLimits: {
      maxOldGenerationSizeMb: 192,
      maxYoungGenerationSizeMb: 24,
      stackSizeMb: 4,
    },
  });
  const timer = setTimeout(() => result.reject(Error("附件解析超时")), 8000);
  worker.once("message", (value) => {
    if (value.error) result.reject(Error(value.error));
    else result.resolve(value.text);
  });
  worker.once("error", () =>
    result.reject(Error("附件解析失败，请检查原文件")),
  );
  worker.once("exit", () => result.reject(Error("未取得可读的附件内容")));
  try {
    return await result.promise;
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}
export async function filePreview(name, data) {
  if (!readable(name)) return "";
  try {
    return (
      clip(await documentText(name, data), 5000) ||
      "附件没有可提取的文本，扫描件请改发清晰图片。"
    );
  } catch {
    return "无法读取文件，可能已加密、损坏或超过处理限制。请提供可复制的文本。";
  }
}
export async function readPortion(tools, sid, name, part = 1) {
  const rank = Number(part);
  if (!Number.isSafeInteger(rank) || rank < 1)
    throw Error("使用 /read 文件名 [段号]");
  const data = await documentText(name, await tools.read(sid, name));
  const chunks = Math.ceil(data.length / 8000) || 1;
  if (rank > chunks) throw Error("只有 " + chunks + " 段");
  return {
    part: rank,
    total: chunks,
    text: data.slice((rank - 1) * 8000, rank * 8000),
  };
}
