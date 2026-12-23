import { test } from "node:test";
import assert from "node:assert/strict";
import { zipSync, strToU8 } from "fflate";
import { documentText, filePreview, readPortion } from "../src/file-text.js";
import { fixture, response } from "./fixtures.js";

function zip(files) {
  return Buffer.from(
    zipSync(
      Object.fromEntries(
        Object.entries(files).map(([name, data]) => [name, strToU8(data)]),
      ),
    ),
  );
}

function makePdf() {
  const stream = "BT /F1 12 Tf 20 50 Td (Schedule Friday) Tj ET";
  const parts = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 180] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    "<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let text = "%PDF-1.4\n",
    xref = "xref\n0 6\n0000000000 65535 f \n";
  for (const [i, x] of parts.entries()) {
    xref += String(text.length).padStart(10, "0") + " 00000 n \n";
    text += i + 1 + " 0 obj\n" + x + "\nendobj\n";
  }
  return Buffer.from(
    text +
      xref +
      "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" +
      text.length +
      "\n%%EOF",
  );
}
const doc = zip({
  "word/document.xml":
    "<w:document><w:p><w:r><w:t>项目</w:t></w:r><w:r><w:t>计划</w:t></w:r></w:p><w:p><w:t>周五 &amp; 周六</w:t></w:p></w:document>",
  "word/comments.xml": "never visible",
});
test("extracts PDF and OOXML text in an isolated thread without comments or hidden relations", async () => {
  assert.equal(await documentText("plan.docx", doc), "项目计划\n周五 & 周六");
  assert.match(await documentText("agenda.pdf", makePdf()), /Schedule Friday/);
  const slides = zip({
    "ppt/slides/slide10.xml": "<a:p><a:t>ten</a:t></a:p>",
    "ppt/slides/slide2.xml": "<a:p><a:t>two</a:t></a:p>",
  });
  assert.match(
    await documentText("plan.pptx", slides),
    /幻灯片 2\ntwo[\s\S]+幻灯片 10\nten/,
  );
});
test("shared Excel data, cached values, inline strings and cell locations are retained", async () => {
  const bytes = zip({
    "xl/sharedStrings.xml": "<sst><si><t>合计</t></si></sst>",
    "xl/worksheets/sheet1.xml":
      '<worksheet><row r="2"><c r="A2" t="s"><v>0</v></c><c r="C2"><f>SUM(1,1)</f><v>2</v></c><c r="E2" t="inlineStr"><is><t>完成</t></is></c></row></worksheet>',
  });
  assert.equal(
    await documentText("plan.xlsx", bytes),
    "工作表 1\nA2 合计\tC2 2\tE2 完成",
  );
});
test("truncated, oversized, encrypted-looking or unsupported files produce no fabricated preview", async () => {
  assert.match(
    await filePreview("broken.pdf", Buffer.from("test")),
    /无法读取/,
  );
  await assert.rejects(
    documentText("large.docx", Buffer.alloc(13 * 1024 * 1024)),
    /12 MB/,
  );
  await assert.rejects(
    documentText(
      "invalid.docx",
      zip({ "word/document.xml": "<!DOCTYPE document><document/>" }),
    ),
    /无法解析/,
  );
  assert.equal(await filePreview("other.exe", Buffer.from("binary")), "");
});
test("Feishu file delivery feeds text to the turn and keeps manual access scoped by session", async (t) => {
  const { send, port, engine, db } = await fixture(t, async ({ files }) => {
    assert.match(files[0].preview, /项目计划/);
    return response("周五和周六");
  });
  port.download = async () => doc;
  await send({ file_name: "计划.docx", file_key: "binary" }, { type: "file" });
  const [name] = await engine.tools.list("team");
  assert.equal(db.list("run")[0].state, "done");
  assert.equal((await readPortion(engine.tools, "team", name)).total, 1);
  assert.equal(await send("/read " + name), "command");
  assert.equal(await send("/read " + name, { chat: "other" }), "rejected");
});
