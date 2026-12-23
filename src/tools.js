import { spawn } from "node:child_process";
import {
  mkdir,
  writeFile,
  readFile,
  readdir,
  lstat,
  realpath,
} from "node:fs/promises";
import { join, basename } from "node:path";
import { hash, uid, clip, clean } from "./store.js";

export async function processOutput(
  file,
  args,
  { cwd, env, signal, stdin = "", limit = 1048576, onLine },
) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd,
      env,
      signal,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "",
      err = "",
      partial = "",
      size = 0;
    child.on("error", reject);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (s) => {
      size += Buffer.byteLength(s);
      if (size > limit) {
        child.kill("SIGKILL");
        reject(Error("工具输出过大"));
        return;
      }
      out += s;
      if (onLine) {
        const lines = (partial + s).split("\n");
        partial = lines.pop();
        for (const line of lines) onLine(line);
      }
    });
    child.stderr.on("data", (s) => {
      err = (err + s).slice(-1800);
    });
    child.on("close", (code) =>
      code === 0
        ? resolve(out)
        : reject(Error(file + " 异常退出 " + code + " " + clean(err))),
    );
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
  });
}
export class Tools {
  constructor(config) {
    this.config = config;
  }
  async folder(sid) {
    const folder = join(this.config.root, "files", hash(sid));
    await mkdir(folder, { recursive: true, mode: 0o700 });
    if (
      (await realpath(folder)) !==
      join(await realpath(this.config.root), "files", hash(sid))
    )
      throw Error("拒绝符号链接工作区");
    return folder;
  }
  async path(sid, name, create = false) {
    if (
      !name ||
      name !== basename(name) ||
      name.startsWith(".") ||
      name.length > 160 ||
      /[\x00-\x1f\\]/.test(name)
    )
      throw Error("请使用不含目录的普通文件名");
    const file = join(await this.folder(sid), name);
    const stat = await lstat(file).catch((e) => {
      if (create && e.code === "ENOENT") return null;
      throw e;
    });
    if (stat && (!stat.isFile() || stat.nlink > 1 || stat.size > 12582912))
      throw Error("拒绝读取链接、设备或超大文件");
    return file;
  }
  async list(sid) {
    const items = await readdir(await this.folder(sid), {
      withFileTypes: true,
    });
    return items
      .filter((i) => i.isFile() && !i.name.startsWith("."))
      .map((x) => x.name)
      .slice(0, 120);
  }
  async write(sid, name, data) {
    if (Buffer.byteLength(data) > 12582912) throw Error("文件过大");
    const file = await this.path(sid, name, true);
    await writeFile(file, data, { mode: 0o600, flag: "wx" });
    return name;
  }
  async read(sid, name) {
    return readFile(await this.path(sid, name));
  }
  async attach(input, port) {
    const files = [];
    for (const item of (input.files || []).slice(0, 8)) {
      const name =
        hash((item.mid || input.mid) + item.key).slice(0, 10) +
        "-" +
        clip(basename(item.name).replace(/[^\p{L}\d._-]/gu, "_"), 70);
      const file = await this.path(input.sid, name, true);
      let data;
      try {
        data = await readFile(file);
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
        data = await port.download(item.mid || input.mid, item);
        await this.write(input.sid, name, data);
      }
      const mime = item.kind === "image" ? imageType(data) : null;
      files.push({
        name,
        file,
        mime,
        preview: /\.(md|txt|csv|log|json|js|ts|py)$/i.test(name)
          ? clip(data.toString("utf8"), 5000)
          : "",
      });
    }
    return files;
  }
  async execute(sid, command, signal) {
    const image = this.config.SANDBOX_IMAGE;
    if (!image || !/^[a-z0-9][a-z0-9.:@/_-]*$/i.test(image))
      throw Error("请先配置本地容器镜像");
    const path = await this.folder(sid);
    const name = "foreman-" + uid();
    const opts = {
      cwd: path,
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      signal: AbortSignal.any([signal, AbortSignal.timeout(45000)]),
    };
    const args = [
      "run",
      "--rm",
      "--pull=never",
      "--name",
      name,
      "--network=none",
      "--cap-drop=ALL",
      "--read-only",
      "--security-opt=no-new-privileges",
      "--pids-limit=96",
      "--memory=512m",
      "--cpus=1",
      "--tmpfs=/tmp:size=64m",
      "--user",
      String(process.getuid?.() || 1000) +
        ":" +
        String(process.getgid?.() || 1000),
      "--mount",
      "type=bind,source=" + path + ",target=/work",
      "-w",
      "/work",
      "--entrypoint",
      "/bin/sh",
      image,
      "-c",
      command,
    ];
    try {
      return await processOutput("docker", args, opts);
    } catch (e) {
      await processOutput("docker", ["rm", "-f", name], {
        ...opts,
        signal: AbortSignal.timeout(5000),
      }).catch(() => {});
      throw e;
    }
  }
  async review(ref, diff = true) {
    const match =
      /^(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)(?:#|\/pull\/)(\d+)\/?$/.exec(
        ref,
      );
    if (!match || !this.config.REVIEW_REPOS.includes(match[1]))
      throw Error("请先配置允许审阅的项目，再指定 owner/repo#编号");
    const [, repo, num] = match;
    const headers = { Accept: "application/vnd.github+json" };
    if (this.config.GITHUB_TOKEN)
      headers.Authorization = "Bearer " + this.config.GITHUB_TOKEN;
    async function query(path) {
      const res = await fetch(
        "https://api.github.com/repos/" + repo + "/pulls/" + num + path,
        { headers, redirect: "error", signal: AbortSignal.timeout(16000) },
      );
      if (!res.ok) throw Error("GitHub API " + res.status);
      return res.json();
    }
    const pr = await query("");
    const state = {
      repo,
      num,
      title: pr.title,
      state: pr.state,
      head: pr.head.sha,
      merged: pr.merged,
      comments: pr.review_comments,
    };
    if (diff) {
      state.summary = clip(pr.body, 2000);
      state.files = (await query("/files?per_page=50")).map((f) => ({
        path: f.filename,
        change: f.status,
        patch: clip(f.patch, 4000),
      }));
      state.total = pr.changed_files;
    }
    return state;
  }
}
function imageType(data) {
  if (data.subarray(0, 3).equals(Buffer.from([255, 216, 255])))
    return "image/jpeg";
  if (data.subarray(1, 4).toString() === "PNG") return "image/png";
  if (data.subarray(0, 3).toString() === "GIF") return "image/gif";
  if (data.subarray(8, 12).toString() === "WEBP") return "image/webp";
  return null;
}
