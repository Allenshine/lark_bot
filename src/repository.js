import { clip } from "./store.js";
export function parseReview(input, allowed) {
  const match =
    /^(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)(?:#|\/pull\/)([1-9]\d*)\/?$/.exec(
      input,
    );
  if (
    !match ||
    !allowed.includes(match[1]) ||
    match[1].split("/").some((x) => [".", ".."].includes(x))
  )
    throw Error("请先配置允许审阅的项目，再指定 owner/repo#编号");
  return {
    repo: match[1],
    num: Number(match[2]),
    label: match[1] + "#" + match[2],
  };
}

export class PullRequests {
  constructor(config, transport = fetch) {
    this.config = config;
    this.transport = transport;
  }
  async get(path) {
    const headers = { Accept: "application/vnd.github+json" };
    if (this.config.GITHUB_TOKEN)
      headers.Authorization = "Bearer " + this.config.GITHUB_TOKEN;
    const r = await this.transport("https://api.github.com/repos/" + path, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) {
      const until = Number(r.headers?.get("x-ratelimit-reset"));
      if (
        [403, 429].includes(r.status) &&
        r.headers?.get("x-ratelimit-remaining") === "0" &&
        until
      )
        throw Error(
          "GitHub 本次配额已用完，可在 " +
            new Date(until * 1000).toISOString() +
            " 后重试",
        );
      throw Error("GitHub API " + r.status);
    }
    return r.json();
  }
  async pages(path, limit) {
    const items = [];
    for (let page = 1; page <= Math.ceil(limit / 100); page++) {
      const group = await this.get(path + "?per_page=100&page=" + page);
      if (!Array.isArray(group)) throw Error("GitHub 返回了无效的文件列表");
      items.push(...group);
      if (group.length < 100) break;
    }
    return items.slice(0, limit);
  }
  async inspect(ref, includeDiff = true) {
    const { repo, num, label } = parseReview(ref, this.config.REVIEW_REPOS);
    const path = repo + "/pulls/" + num;
    const pr = await this.get(path);
    const meta = {
      repo,
      num,
      label,
      url: "https://github.com/" + repo + "/pull/" + num,
      title: pr.title,
      state: pr.state,
      head: pr.head.sha,
      base: pr.base.sha,
      merged: !!pr.merged,
      draft: !!pr.draft,
      author: pr.user?.login,
      comments: pr.review_comments,
      total: pr.changed_files,
      updated: pr.updated_at,
      additions: pr.additions,
      deletions: pr.deletions,
    };
    if (!includeDiff) return meta;
    const files = await this.pages(
      path + "/files",
      Math.min(3000, Math.max(1, meta.total)),
    );
    const head = await this.get(path);
    if (meta.head !== head.head.sha || meta.base !== head.base.sha)
      throw Error("拉取期间代码发生变化，请重新审阅");
    let remaining = 750000;
    meta.files = files.map((f) => {
      const raw = f.patch || "";
      const patch = raw.slice(0, Math.min(40000, remaining));
      remaining -= patch.length;
      return {
        path: f.filename,
        old: f.previous_filename,
        change: f.status,
        added: f.additions,
        removed: f.deletions,
        patch,
        incomplete: !raw || patch.length !== raw.length,
      };
    });
    meta.incomplete =
      files.length < meta.total || meta.files.some((f) => f.incomplete);
    meta.summary = clip(pr.body, 2500);
    return meta;
  }
}

function chunks(patch) {
  const output = [];
  let block = "",
    old = 0,
    current = 0;
  for (const line of patch.split("\n")) {
    const start = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (start) {
      old = Number(start[1]);
      current = Number(start[2]);
    }
    const position = start
      ? ""
      : line.startsWith("-")
        ? "old " + old
        : "new " + current;
    const prefix = position ? position + " " : "";
    for (const part of line.match(/[\s\S]{1,900}/g) || [""]) {
      const row = prefix + part + "\n";
      if (block && block.length + row.length > 1120) {
        output.push(block);
        block = "";
      }
      block += row;
    }
    if (!start && !line.startsWith("\\")) {
      if (!line.startsWith("+")) old++;
      if (!line.startsWith("-")) current++;
    }
  }
  if (block) output.push(block);
  return output;
}
export function splitReview(meta) {
  const groups = [];
  let size = 0;
  for (const file of meta.files) {
    if (!file.patch) continue;
    const pieces = chunks(file.patch);
    for (const [i, piece] of pieces.entries()) {
      const part =
        clip(file.path, 180) +
        " [" +
        (i + 1) +
        "/" +
        pieces.length +
        "]\n" +
        piece;
      if (!groups.length || size + part.length > 1500) {
        groups.push([]);
        size = 0;
      }
      groups.at(-1).push(part);
      size += part.length + 1;
    }
  }
  return groups.map((rows) => rows.join("\n"));
}
