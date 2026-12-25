import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
const script = fileURLToPath(new URL("../scripts/project.js", import.meta.url));

export function watchProjects(db, root, interval = 300_000) {
  let worker,
    closed = false;
  function refresh() {
    if (
      closed ||
      worker ||
      !db.first(
        "SELECT 1 FROM objects WHERE category='projectTracking' LIMIT 1",
      )
    )
      return;
    worker = execFile(
      process.execPath,
      [script, "--scheduled"],
      {
        cwd: root,
        env: { PATH: process.env.PATH },
        timeout: 180_000,
      },
      (error) => {
        worker = undefined;
        if (error && !closed)
          console.warn("部分项目同步失败，可使用 npm run project -- sync 复查");
      },
    );
  }
  const timer = setInterval(refresh, interval);
  timer.unref();
  refresh();
  return () => {
    closed = true;
    clearInterval(timer);
    worker?.kill();
  };
}
