import { readdir, readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";

const lock = JSON.parse(await readFile("package-lock.json", "utf8"));
for (const [name, entry] of Object.entries(lock.packages)) {
  if (!name) continue;
  assert.equal(
    new URL(entry.resolved).origin,
    "https://registry.npmjs.org",
    name,
  );
  assert.ok(entry.integrity, name);
}
let count = 0;
for (const base of ["src", "scripts", "web", "test"]) {
  const files = await readdir(base, { recursive: true });
  for (const file of files.filter((f) => f.endsWith(".js"))) {
    const result = spawnSync(process.execPath, ["--check", base + "/" + file], {
      encoding: "utf8",
    });
    if (result.status !== 0) throw Error(result.stderr);
    count++;
  }
}
console.log(
  count +
    " JavaScript modules checked. Every locked package has integrity metadata and a public npm registry URL.",
);
