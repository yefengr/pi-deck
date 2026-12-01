// 使用本机镜像运行回环浏览器 → Relay → Host → Worker；不拉取镜像。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chromium, expect } from "playwright/test";
import { eventually, fixture } from "../../host/test/fixture.mjs";

const CONTAINER_PORT = "3000/tcp";
const VERIFY_TIMEOUT = 45_000;
const [relayImage, pwaImage, ...extra] = process.argv.slice(2);
assert(relayImage && pwaImage && extra.length === 0, "Usage: node pwa/scripts/smoke-containers.mjs <relay-image> <pwa-image>");

function docker(args) {
  return execFileSync("docker", args, { encoding: "utf8", timeout: 30_000 }).trim();
}

function imageId(reference) {
  const id = docker(["image", "inspect", "--format", "{{.Id}}", "--", reference]);
  assert.match(id, /^sha256:[a-f0-9]{64}$/);
  return id;
}

function inspect(container) {
  return JSON.parse(docker(["container", "inspect", container]))[0];
}

async function startContainer(id, cleanup, configuration = []) {
  const runId = randomUUID();
  const container = `pi-deck-smoke-${runId}`;
  const ownership = `io.pi-deck.smoke=${runId}`;
  // 使用固定 token 过滤，只清理当前脚本创建的容器；即使命令未返回 ID 也能回收。
  cleanup.push(() => {
    const current = docker(["ps", "-aq", "--filter", `label=${ownership}`]);
    if (current) docker(["rm", "--force", ...current.split("\n")]);
    assert.equal(docker(["ps", "-aq", "--filter", `label=${ownership}`]), "");
  });
  docker(["run", "--detach", "--pull=never", "--name", container, "--label", ownership,
    "--publish", "127.0.0.1::3000", "--health-interval", "1s", ...configuration, id]);
  const port = await eventually(() => {
    const state = inspect(container);
    assert.equal(state.Image, id);
    assert.ok(state.State.Running, "container exited before becoming healthy");
    assert.notEqual(state.State.Health?.Status, "unhealthy");
    const binding = state.NetworkSettings.Ports[CONTAINER_PORT]?.[0];
    if (state.State.Health?.Status !== "healthy" || !binding) return undefined;
    assert.equal(binding.HostIp, "127.0.0.1");
    return Number(binding.HostPort);
  }, VERIFY_TIMEOUT);
  const uid = Number(docker(["exec", container, "id", "-u"]));
  assert.ok(Number.isInteger(uid) && uid > 0, "container must run as non-root");
  return { port, uid };
}

async function browserRoundTrip(f, base, relayUrl, project) {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    let unexpectedRequests = 0;
    await context.route((url) => url.origin !== base, async (route) => {
      unexpectedRequests += 1;
      await route.abort("blockedbyclient");
    });
    await context.routeWebSocket((url) => url.origin !== relayUrl, async (socket) => {
      unexpectedRequests += 1;
      await socket.close();
    });
    await context.grantPermissions(["local-network-access"], { origin: base });
    await context.addInitScript(() => window.localStorage.setItem("pi-deck-language", "zh"));
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    let sessionReady = false;
    let invalidFrame = false;
    page.on("websocket", (active) => {
      if (new URL(active.url()).origin !== relayUrl) return;
      active.on("framereceived", ({ payload }) => {
        try {
          const packet = JSON.parse(String(payload));
          if (packet.type === "route" && packet.purpose === "session") {
            sessionReady ||= JSON.parse(Buffer.from(packet.ct, "base64").toString("utf8")).type === "session_ready";
          }
        } catch { invalidFrame = true; }
      });
    });
    const socket = page.waitForEvent("websocket", { predicate: (ws) => ws.url() === `${relayUrl}/` || ws.url() === relayUrl });
    await Promise.all([page.goto(`${base}/app`), socket]);
    const check = expect.configure({ timeout: 15_000 });
    await check(page.locator('meta[name="pi-deck-default-relay-url"]')).toHaveAttribute("content", relayUrl);
    await page.getByRole("button", { name: "开始配对", exact: true }).click();
    const { code } = await f.cli("pair");
    await page.getByRole("dialog").getByPlaceholder("K7MP4Q2D").fill(code);
    await check(page.locator(".pwa-console-status")).toHaveText("设备控制在线");
    assert.deepEqual(await f.cli("ps"), []);
    await page.getByRole("button", { name: `启动 ${project.name}`, exact: true }).click();
    await check(page.locator('.pwa-console-row[data-state="ready"]')).toHaveCount(1);
    await page.getByRole("button", { name: /进入.*的会话/ }).click();
    await check.poll(() => sessionReady).toBe(true);
    const text = "container-smoke-loopback";
    const composer = page.getByPlaceholder("向 Pi 发送消息…");
    await check(composer).toBeEnabled();
    await composer.pressSequentially(text);
    await check(composer).toHaveValue(text);
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await check(page.locator(".pwa-message-list").getByText("local fixture", { exact: true })).toBeVisible();
    assert.equal(f.inputs.length, 1);
    assert.ok(f.inputs[0].text.includes(text));
    assert.equal(unexpectedRequests, 0, "browser attempted requests outside the two smoke origins");
    assert.equal(invalidFrame, false, "unexpected Relay frame encoding");
  } finally { await browser.close(); }
}

const cleanup = [];
const ids = { relay: imageId(relayImage), pwa: imageId(pwaImage) };
try {
  const relay = await startContainer(ids.relay, cleanup);
  const relayHealth = await fetch(`http://127.0.0.1:${relay.port}/health`, { signal: AbortSignal.timeout(3_000) });
  assert.equal(relayHealth.status, 200);
  await relayHealth.arrayBuffer();
  const relayUrl = `ws://127.0.0.1:${relay.port}`;
  const pwa = await startContainer(ids.pwa, cleanup, ["--env", `PI_DECK_DEFAULT_RELAY_URL=${relayUrl}`]);
  const base = `http://127.0.0.1:${pwa.port}`;
  const f = await fixture({ after: (close) => cleanup.push(close) }, { relay: false, hostname: "deck-container-host" });
  const project = await f.cli("project", "add", f.project);
  await f.host(relay.port);
  await eventually(async () => (await f.cli("status")).relay_online);
  await browserRoundTrip(f, base, relayUrl, project);
  console.log(JSON.stringify({ images: ids, relay_uid: relay.uid, pwa_uid: pwa.uid,
    healthy: ["relay", "pwa"], runtime_relay_url: "verified", pair_and_worker_reply: "verified" }));
} finally {
  const failures = [];
  for (const close of cleanup.reverse()) {
    try { await close(); } catch (error) { failures.push(error); }
  }
  if (failures.length) throw new AggregateError(failures, "smoke resources were not fully cleaned up");
}
