import { workerData, parentPort } from "node:worker_threads";
import { Bash } from "just-bash";

// Supply only in-memory copies. There is no host directory mount, URL handler or native shell.
const virtual = new Bash({
  files: { "/work/.workspace": "", ...workerData.files },
  cwd: "/work",
  env: { LANG: "C", HOME: "/work" },
  commands: [
    "cat",
    "cut",
    "echo",
    "head",
    "tail",
    "wc",
    "sort",
    "uniq",
    "grep",
    "rg",
    "awk",
    "sed",
    "jq",
    "tr",
    "ls",
    "find",
    "printf",
    "column",
    "paste",
    "diff",
    "date",
    "basename",
    "dirname",
    "seq",
    "rev",
    "tac",
    "tee",
    "mkdir",
    "cp",
    "mv",
    "touch",
  ],
  executionLimits: {
    maxExecutionTimeMs: 5000,
    maxCommandCount: 800,
    maxLoopIterations: 4000,
    maxOutputSize: 128 * 1024,
    maxFileSystemBytes: 10 * 1024 * 1024,
    maxCallDepth: 24,
    maxLiveBytes: 48 * 1024 * 1024,
    maxInputBytes: 5 * 1024 * 1024,
  },
});
try {
  const result = await virtual.exec(workerData.command);
  parentPort.postMessage({
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
  });
} catch {
  parentPort.postMessage({
    exitCode: 1,
    stderr: "命令执行失败，请检查语法和资源限制",
  });
}
