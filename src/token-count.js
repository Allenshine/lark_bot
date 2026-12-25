import { documentText } from "./file-text.js";
export async function tokenCount(tools, sid, kind, raw) {
  if (!["text", "file"].includes(kind) || !raw)
    throw Error("请使用 /tokens text 内容 或 /tokens file 文件名");
  const content =
    kind === "file" ? await documentText(raw, await tools.read(sid, raw)) : raw;
  if (content.length > 1000000) throw Error("单次最多计数一百万个字符");
  const { countTokens } = await import("gpt-tokenizer/encoding/o200k_base");
  return {
    encoding: "o200k_base",
    tokens: countTokens(content, {
      allowedSpecial: new Set(),
      disallowedSpecial: new Set(),
    }),
    characters: Array.from(content).length,
  };
}
