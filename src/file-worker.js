import { parentPort, workerData } from "node:worker_threads";
import { fromBuffer } from "yauzl";
import { promisify } from "node:util";
import { SaxesParser } from "saxes";

const limits = {
  page: 100,
  archive: 20 * 1024 * 1024,
  entry: 6 * 1024 * 1024,
  text: 150000,
  items: 4000,
  sections: 120,
};
const { kind, bytes } = workerData;

async function pdf() {
  const { getDocumentProxy } = await import("unpdf");
  const doc = await getDocumentProxy(bytes, {
    verbosity: 0,
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
    stopAtErrors: true,
  });
  let text = "";
  try {
    let empty = true;
    for (let i = 1; i <= Math.min(limits.page, doc.numPages); i++) {
      const page = await doc.getPage(i);
      const data = await page.getTextContent();
      const lines = data.items
        .map((x) => (x.str ? x.str + (x.hasEOL ? "\n" : " ") : ""))
        .join("")
        .trim();
      if (lines) empty = false;
      text += "\n\n第 " + i + " 页\n" + (lines || "（无文本层）");
      page.cleanup();
      if (text.length > limits.text) break;
    }
    if (empty) return "";
    if (doc.numPages > limits.page) text += "\n已省略后续页面";
    return text.trim();
  } finally {
    await doc.cleanup();
  }
}
function parse(data, hooks) {
  const reader = new SaxesParser({ xmlns: false });
  let depth = 0,
    nodes = 0;
  reader.on("doctype", () => {
    throw Error("doctype");
  });
  reader.on("opentag", ({ name, attributes }) => {
    if (++depth > 120 || ++nodes > 200000) throw Error("tree too large");
    hooks.open?.(name.split(":").at(-1), attributes);
  });
  reader.on("closetag", ({ name }) => {
    depth--;
    hooks.close?.(name.split(":").at(-1));
  });
  reader.on("text", (s) => hooks.text?.(s));
  reader.on("cdata", (s) => hooks.text?.(s));
  reader.write(new TextDecoder("utf-8", { fatal: true }).decode(data)).close();
}
function prose(data) {
  let text = "",
    inside = false;
  parse(data, {
    open(tag) {
      if (tag === "t") inside = true;
      if (tag === "tab") text += "\t";
      if (tag === "br") text += "\n";
    },
    text(value) {
      if (inside) text += value;
    },
    close(tag) {
      if (tag === "t") inside = false;
      if (tag === "p") text += "\n";
      if (tag === "tc") text += "\t";
    },
  });
  return text.trim();
}
function dictionary(data) {
  if (!data) return [];
  const result = [];
  let active = false,
    value = "";
  parse(data, {
    open(tag) {
      if (tag === "si") value = "";
      if (tag === "t") active = true;
    },
    text(s) {
      if (active) value += s;
    },
    close(tag) {
      if (tag === "t") active = false;
      if (tag === "si") result.push(value);
    },
  });
  return result;
}
function sheet(data, strings) {
  let cell = "",
    type = "",
    col = "",
    inside = false,
    output = "",
    count = 0,
    ref = "";
  parse(data, {
    open(tag, attrs) {
      if (tag === "row") ref = attrs.r || "";
      if (tag === "c") {
        type = attrs.t;
        col = attrs.r || "";
        cell = "";
      }
      if (tag === "v" || tag === "t") inside = true;
    },
    text(s) {
      if (inside) cell += s;
    },
    close(tag) {
      if (tag === "t" || tag === "v") inside = false;
      if (tag === "c") {
        if (++count > 30000 || output.length > limits.text)
          throw Error("table too large");
        const value =
          type === "s"
            ? (strings[Number(cell)] ?? "")
            : type === "b"
              ? cell === "1"
                ? "TRUE"
                : "FALSE"
              : cell;
        output += (col || ref) + " " + value.slice(0, 4000) + "\t";
      }
      if (tag === "row") output += "\n";
    },
  });
  return output.trim();
}
function allowed(path) {
  if (kind === "docx") return path === "word/document.xml";
  if (kind === "xlsx")
    return /^xl\/(?:sharedStrings|worksheets\/sheet\d+)\.xml$/.test(path);
  return /^ppt\/slides\/slide\d+\.xml$/.test(path);
}
async function collect() {
  const file = await promisify(fromBuffer)(Buffer.from(bytes), {
    lazyEntries: true,
    autoClose: false,
    validateEntrySizes: true,
  });
  const pieces = new Map();
  let pending = 0;
  try {
    if (file.entryCount > limits.items) throw Error("too many entries");
    const read = promisify(file.openReadStream.bind(file));
    await new Promise((resolve, reject) => {
      file.once("end", resolve);
      file.once("error", reject);
      file.on("entry", async (entry) => {
        try {
          if (allowed(entry.fileName)) {
            if (
              entry.uncompressedSize > limits.entry ||
              pieces.size >= limits.sections ||
              entry.isEncrypted() ||
              pieces.has(entry.fileName)
            )
              throw Error("zip entry");
            const input = await read(entry);
            const buffers = [];
            for await (const part of input) {
              pending += part.length;
              if (pending > limits.archive) throw Error("archive too large");
              buffers.push(part);
            }
            pieces.set(entry.fileName, Buffer.concat(buffers));
          }
          file.readEntry();
        } catch (e) {
          reject(e);
        }
      });
      file.readEntry();
    });
  } finally {
    file.close();
  }
  return pieces;
}
async function office() {
  const files = await collect();
  if (kind === "docx") {
    const document = files.get("word/document.xml");
    if (!document) throw Error("document required");
    return prose(document);
  }
  const strings = dictionary(files.get("xl/sharedStrings.xml"));
  const entries = Array.from(files.keys())
    .filter((x) => /\d+\.xml$/.test(x))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  if (!entries.length) throw Error("empty");
  let text = "";
  for (const path of entries) {
    const index = path.match(/(\d+)\.xml$/)[1];
    const block =
      kind === "xlsx"
        ? sheet(files.get(path), strings)
        : prose(files.get(path));
    text +=
      "\n\n" + (kind === "xlsx" ? "工作表 " : "幻灯片 ") + index + "\n" + block;
    if (text.length > limits.text) break;
  }
  return text.trim();
}
try {
  const text = await (kind === "pdf" ? pdf() : office());
  parentPort.postMessage({
    text:
      text.length > limits.text
        ? text.slice(0, limits.text) + "\n内容已截断"
        : text,
  });
} catch {
  parentPort.postMessage({ error: "无法解析文件，可能已加密、损坏或过大" });
}
