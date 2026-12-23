import { uid } from "./store.js";
export async function readCompletion(res, onText) {
  if (!res.headers.get("content-type")?.includes("text/event-stream"))
    return res.json();
  const decoder = new TextDecoder();
  let fragment = "",
    body = "",
    usage,
    finished = false,
    bytes = 0,
    complete = false;
  const calls = new Map();
  function consume(line) {
    if (!line.startsWith("data:")) return;
    const event = line.slice(5).trim();
    if (!event) return;
    if (event === "[DONE]") {
      complete = true;
      return;
    }
    const chunk = JSON.parse(event);
    if (chunk.error) throw Error("模型在生成过程中返回错误");
    if (chunk.usage) usage = chunk.usage;
    const part = chunk.choices?.[0];
    if (!part) return;
    if (part.finish_reason) finished = true;
    const delta = part.delta || {};
    if (typeof delta.content === "string" && delta.content) {
      body += delta.content;
      onText?.(body);
    }
    if (delta.refusal) body += delta.refusal;
    for (const item of delta.tool_calls || []) {
      const index = item.index ?? 0;
      const record = calls.get(index) || {
        type: "function",
        function: { name: "", arguments: "" },
      };
      if (item.id) record.id = item.id;
      record.function.name += item.function?.name || "";
      record.function.arguments += item.function?.arguments || "";
      calls.set(index, record);
    }
  }
  for await (const chunk of res.body) {
    bytes += chunk.length;
    if (bytes > 8 * 1024 * 1024) throw Error("模型响应过大");
    fragment += decoder.decode(chunk, { stream: true });
    const lines = fragment.split("\n");
    fragment = lines.pop();
    for (const line of lines) consume(line);
    if (complete) break;
  }
  if (!complete) consume(fragment + decoder.decode());
  if (!finished && !complete) throw Error("模型输出中断，可从最近一步继续");
  const tool_calls = [...calls]
    .sort(([a], [b]) => a - b)
    .map(([, c]) => ({ ...c, id: c.id || uid() }));
  return { usage, choices: [{ message: { content: body, tool_calls } }] };
}
