import { Worker } from "node:worker_threads";
import { clean } from "./store.js";

const plain =
  /\.(txt|md|csv|tsv|json|ndjson|jsonl|xml|yaml|yml|html|log|sql|ini|toml|js|ts|py)$/i;
export async function worksheet(tools, sid, command, signal) {
  if (!command?.trim() || command.length > 8000)
    throw Error("请提供 1 到 8000 字的处理指令");
  signal.throwIfAborted();
  const files = {};
  let size = 0;
  for (const name of await tools.list(sid)) {
    if (!plain.test(name)) continue;
    const bytes = await tools.read(sid, name);
    if (bytes.includes(0)) continue;
    size += bytes.length;
    if (size > 4 * 1024 * 1024)
      throw Error("当前会话的文本附件超过工作区 4 MB 限制");
    files["/work/" + name] = new TextDecoder("utf-8", { fatal: true }).decode(
      bytes,
    );
  }
  signal.throwIfAborted();
  const pending = Promise.withResolvers();
  const worker = new Worker(new URL("./worksheet-worker.js", import.meta.url), {
    env: {},
    execArgv: [],
    workerData: { command, files },
    resourceLimits: {
      maxOldGenerationSizeMb: 144,
      maxYoungGenerationSizeMb: 16,
      stackSizeMb: 4,
    },
  });
  const abort = () => pending.reject(Error("文本工作区操作已取消"));
  const timer = setTimeout(() => pending.reject(Error("文本工作区超时")), 8000);
  signal.addEventListener("abort", abort, { once: true });
  worker.once("message", pending.resolve);
  worker.once("error", (err) => pending.reject(Error(clean(err.message))));
  worker.once("exit", (code) =>
    pending.reject(Error("文本工作区退出 " + code)),
  );
  try {
    const result = await pending.promise;
    if (result.exitCode !== 0) {
      const error = Error(
        clean(result.stderr || "命令退出 " + result.exitCode),
      );
      error.exitCode = result.exitCode;
      throw error;
    }
    return result.stdout;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    await worker.terminate();
  }
}
