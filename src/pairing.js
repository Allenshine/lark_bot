import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import QRCode from "qrcode";
import { readFile } from "node:fs/promises";

export function pairingPage({ initiate, getStatus, port = 4320 }) {
  const path = "/" + randomBytes(20).toString("hex");
  const server = createServer(async (req, res) => {
    const host = "127.0.0.1:" + server.address().port;
    const send = (status, body = "", type = "text/plain") => {
      res.writeHead(status, {
        "content-type": type + "; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "content-security-policy":
          "default-src 'none'; img-src data:; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
      });
      res.end(body);
    };
    try {
      if (
        req.headers.host !== host ||
        (req.headers.origin && req.headers.origin !== "http://" + host)
      )
        return send(403);
      if (req.url === path && req.method === "GET")
        return send(
          200,
          await readFile(new URL("../web/connect.html", import.meta.url)),
          "text/html",
        );
      if (req.url === "/connect.js" && req.method === "GET")
        return send(
          200,
          await readFile(new URL("../web/connect.js", import.meta.url)),
          "text/javascript",
        );
      if (req.url === "/connect.css" && req.method === "GET")
        return send(
          200,
          await readFile(new URL("../web/connect.css", import.meta.url)),
          "text/css",
        );
      if (req.url !== path + "/state" || req.headers["x-pairing"] !== "local")
        return send(404);
      if (req.method === "POST") await initiate();
      else if (req.method !== "GET") return send(405);
      const { phase, url, expires, model, seen, trials } = await getStatus();
      const payload = { phase, model };
      if (Array.isArray(seen) && ["ready", "online", "model"].includes(phase)) {
        if (trials)
          payload.trials = Object.fromEntries(
            ["group", "private", "topic"]
              .filter((k) =>
                ["sent", "clicked", "answered", "expired"].includes(trials[k]),
              )
              .map((k) => [k, trials[k]]),
          );
        payload.seen = [
          "mention",
          "card",
          "click",
          "refresh",
          "model",
          "reply",
          "replyInThread",
        ].filter((k) => seen.includes(k));
      }
      if (phase === "waiting" && url && expires > Date.now()) {
        const parsed = new URL(url);
        if (
          parsed.origin !== "https://open.feishu.cn" ||
          parsed.username ||
          parsed.password
        )
          return send(502);
        Object.assign(payload, {
          url,
          expires,
          qr: await QRCode.toDataURL(url, {
            width: 580,
            margin: 3,
            errorCorrectionLevel: "M",
          }),
        });
      }
      return send(200, JSON.stringify(payload), "application/json");
    } catch {
      send(503);
    }
  });
  return {
    async listen() {
      await new Promise((done, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", done);
      });
      return "http://127.0.0.1:" + server.address().port + path;
    },
    close() {
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
