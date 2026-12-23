import test from "node:test";
import assert from "node:assert/strict";
import { validAppId, settings, missing } from "../src/settings.js";
import { pairingPage } from "../src/pairing.js";

test("invalid application identifiers fail before the SDK starts", () => {
  for (const id of [
    "cli_fake",
    "CLI_" + "f".repeat(16),
    "cli_" + "0".repeat(17),
    "cli_" + "G".repeat(16),
  ]) {
    assert.equal(validAppId(id), false);
    assert.ok(
      missing(settings({ FEISHU_APP_ID: id })).some((e) =>
        e.includes("FEISHU_APP_ID"),
      ),
    );
  }
  assert.ok(validAppId("cli_" + "Bca1".repeat(4)));
});
test("onboarding page is scoped to this session, does not transmit credentials and cannot be triggered cross-origin", async (t) => {
  let starts = 0;
  const url = "https://open.feishu.cn/page/launcher?example=1";
  const state = {
    phase: "waiting",
    url,
    expires: Date.now() + 120000,
    secret: "not-for-ui",
  };
  const service = pairingPage({
    port: 0,
    initiate: () => starts++,
    getStatus: () => state,
  });
  const entry = await service.listen();
  t.after(() => service.close());
  const headers = { "x-pairing": "local" };
  const html = await fetch(entry);
  assert.equal(html.status, 200);
  assert.equal(html.headers.get("referrer-policy"), "no-referrer");
  assert.equal((await fetch(entry + "/state")).status, 404);
  assert.equal(
    (await fetch(new URL("/random/state", entry), { headers })).status,
    404,
  );
  assert.equal(
    (
      await fetch(entry + "/state", {
        method: "POST",
        headers: { ...headers, origin: "https://example.org" },
      })
    ).status,
    403,
  );
  assert.equal(starts, 0);
  const data = await (
    await fetch(entry + "/state", { method: "POST", headers })
  ).json();
  assert.equal(starts, 1);
  assert.equal(data.url, url);
  assert.match(data.qr, /^data:image\/png;base64,/);
  assert.equal(data.secret, undefined);
  state.url = "https://example.org";
  assert.equal((await fetch(entry + "/state", { headers })).status, 502);
  state.phase = "ready";
  const ready = await (await fetch(entry + "/state", { headers })).json();
  assert.deepEqual(ready, { phase: "ready" });
});
