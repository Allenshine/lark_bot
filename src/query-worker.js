import init from "sql.js";
import { parentPort, workerData } from "node:worker_threads";
const sqlite = await init();
const { source, sql, params } = workerData;
const instance = new sqlite.Database(
  source ? Buffer.from(source, "base64") : undefined,
);

function perform() {
  const prepared = [];
  try {
    instance.run(
      "PRAGMA max_page_count=1024; PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF",
    );
    const commands = instance.iterateStatements(sql);
    for (const stmt of commands) {
      const actual = stmt.getSQL().trim();
      if (
        !/^(select|insert|update|replace|delete|with|create\s+(?:unique\s+)?(?:table|index|view)|drop\s+(?:table|view|index)|alter\s+table)\s/i.test(
          actual,
        )
      )
        throw Error("只支持查询和表、视图、索引的数据操作");
      if (prepared.length >= 12) throw Error("单次最多处理 12 条语句");
      if (prepared.length && params != null)
        throw Error("绑定参数时一次仅允许一条语句");
      if (params != null) stmt.bind(params);
      const columns = stmt.getColumnNames(),
        values = [];
      let size = 0,
        truncated = false;
      while (stmt.step()) {
        if (values.length >= 250 || size >= 50000) {
          truncated = true;
          continue;
        }
        const row = stmt
          .get()
          .map((cell) =>
            cell instanceof Uint8Array ? { binary: cell.length } : cell,
          );
        size += Buffer.byteLength(JSON.stringify(row));
        if (size > 50000) {
          truncated = true;
          continue;
        }
        values.push(row);
      }
      prepared.push({
        columns,
        values,
        truncated,
        changed: columns.length ? 0 : instance.getRowsModified(),
      });
    }
    if (!prepared.length) throw Error("请输入 SQL");
    const schema =
      instance.exec(
        "SELECT name,type,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name",
      )[0]?.values || [];
    const bytes = instance.export();
    if (
      bytes.length > 4194304 ||
      schema.length > 100 ||
      JSON.stringify(schema).length > 65535
    )
      throw Error("数据库达到容量限制");
    return {
      source: Buffer.from(bytes).toString("base64"),
      results: prepared,
      schema,
    };
  } finally {
    instance.close();
  }
}
try {
  parentPort.postMessage(perform());
} catch (error) {
  parentPort.postMessage({ error: error.message });
}
