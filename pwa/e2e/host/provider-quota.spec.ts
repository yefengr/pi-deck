import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { expect, test } from "playwright/test";
import { providerOperationSchema, providerQuotaEventSchema } from "@pi-air/protocol/control";
import { composer, inner, observeWire, pairPage, prepareContext, startLiveSession, startWorld, type World } from "./fixture";

const LOOPBACK = "127.0.0.1";
// 公网字面地址只用于校验和 CONNECT；回环代理永远把它转发到本测试的 TLS 服务。
const QUOTA_IP = "9.9.9.9";
const FAST_NAME = "快速钱包";
const SLOW_NAME = "慢速钱包";
const KEY_MARKER = "quota-e2e-fake-key-only";

async function quotaServer(world: World) {
  const key = join(world.scratch, "quota.key");
  const cert = join(world.scratch, "quota.crt");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert,
    "-days", "1", "-subj", `/CN=${QUOTA_IP}`, "-addext", `subjectAltName=IP:${QUOTA_IP}`,
    "-addext", "extendedKeyUsage=serverAuth"], { stdio: "ignore", timeout: 10_000 });
  const sockets = new Set<Socket>();
  const requests: string[] = [];
  const connects: string[] = [];
  const held = new Map<string, () => void>();
  let phase = 0;
  let holdSlow = true;
  let holdFast = false;
  const track = (socket: Socket) => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); };
  const tls = createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (request, response) => {
    const path = request.url ?? "";
    requests.push(path);
    if (request.headers.authorization !== `Bearer ${KEY_MARKER}` || !/^\/(fast|slow)\/v1\/usage$/.test(path)) {
      response.writeHead(403).end();
      return;
    }
    const fast = path.startsWith("/fast/");
    const send = () => {
      held.delete(path);
      if (response.destroyed) return;
      if (fast && phase > 0) { response.writeHead(429).end(); return; }
      const balance = fast ? 21.5 : phase > 0 ? 20 : 8.5;
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        mode: "unrestricted", isValid: true, planName: "钱包余额", balance, remaining: balance, unit: "USD",
      }));
    };
    if (fast ? holdFast : holdSlow) held.set(path, send);
    else send();
  });
  tls.on("connection", track);
  tls.listen(0, LOOPBACK);
  await once(tls, "listening");
  const address = tls.address();
  if (!address || typeof address === "string") throw new Error("quota TLS fixture not listening");
  const destination = `${QUOTA_IP}:${address.port}`;
  const model = new URL(JSON.parse(readFileSync(join(world.agentDir, "models.json"), "utf8")).providers.fixture.baseUrl);
  const proxy = createHttpServer((request, response) => {
    // Worker 的聊天也遵循 Pi 代理设置；只放行已有的本地假模型，不开放外部转发。
    let target: URL;
    try { target = new URL(request.url ?? ""); } catch { response.writeHead(502).end(); return; }
    if (target.origin !== model.origin) { response.writeHead(502).end(); return; }
    const upstream = httpRequest(target, { method: request.method, headers: request.headers, agent: false }, (reply) => {
      response.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(response);
    });
    upstream.on("error", () => response.destroy());
    request.pipe(upstream);
  });
  proxy.on("connection", track);
  proxy.on("connect", (request, socket, head) => {
    connects.push(request.url ?? "");
    if (request.url !== destination && request.url !== model.host) { socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); return; }
    socket.pause();
    if (head.length) socket.unshift(head);
    const upstream = connect(request.url === destination ? address.port : Number(model.port), LOOPBACK, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      socket.pipe(upstream).pipe(socket);
      socket.resume();
    });
    track(upstream);
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
    socket.once("close", () => upstream.destroy());
  });
  proxy.listen(0, LOOPBACK);
  await once(proxy, "listening");
  const proxyAddress = proxy.address();
  if (!proxyAddress || typeof proxyAddress === "string") throw new Error("quota proxy fixture not listening");
  return {
    baseUrl: `https://${destination}`,
    proxyUrl: `http://${LOOPBACK}:${proxyAddress.port}`,
    modelDestination: model.host,
    cert,
    requests,
    connects,
    releaseSlow() { holdSlow = false; held.get("/slow/v1/usage")?.(); },
    beginRefresh() { phase = 1; holdFast = true; },
    releaseFast() { holdFast = false; held.get("/fast/v1/usage")?.(); },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await Promise.all([tls, proxy].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    },
  };
}

function configureProviders(world: World, fixture: Awaited<ReturnType<typeof quotaServer>>) {
  const groupId = randomUUID();
  const chatId = randomUUID();
  const fastId = randomUUID();
  const slowId = randomUUID();
  const model = JSON.parse(readFileSync(join(world.agentDir, "models.json"), "utf8")).providers.fixture;
  const route = (providerId: string, modelId: string) => ({ provider: "fixture", providerId, modelId });
  writeFileSync(join(world.agentDir, "provider-manager.json"), JSON.stringify({
    version: 4,
    activeGroupId: groupId,
    providers: [
      { id: chatId, name: "本地聊天", provider: "fixture", baseUrl: model.baseUrl },
      { id: fastId, name: FAST_NAME, provider: "fixture", baseUrl: `${fixture.baseUrl}/fast/v1`, quotaTemplate: "sub2api" },
      { id: slowId, name: SLOW_NAME, provider: "fixture", baseUrl: `${fixture.baseUrl}/slow/v1`, quotaTemplate: "sub2api" },
    ],
    codexAccounts: [],
    groups: [
      { id: groupId, name: "额度测试", routes: [route(chatId, "synthetic-1"), route(fastId, "synthetic-2"), route(slowId, "synthetic-thinking")] },
      { id: randomUUID(), name: "仅聊天", routes: [route(chatId, "synthetic-1")] },
    ],
  }), { mode: 0o600 });
  const auth = JSON.parse(readFileSync(join(world.agentDir, "auth.json"), "utf8"));
  for (const id of [chatId, fastId, slowId]) auth[`pm-${id}`] = { type: "api_key", key: KEY_MARKER };
  writeFileSync(join(world.agentDir, "auth.json"), JSON.stringify(auth), { mode: 0o600 });
  writeFileSync(join(world.agentDir, "settings.json"), JSON.stringify({
    defaultProvider: "pm", defaultModel: "synthetic-1", enabledModels: ["pm/*"], httpProxy: fixture.proxyUrl, retry: { enabled: false },
  }));
  const guard = join(world.scratch, "quota-network-guard.mjs");
  const blocked = join(world.scratch, "quota-network-blocked.log");
  writeFileSync(guard, `import { Socket } from 'node:net';
import { appendFileSync } from 'node:fs';
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const options = typeof first === 'object' && first !== null ? first : undefined;
  const host = options?.host ?? args[1];
  if (!options?.path && host !== '127.0.0.1' && host !== '::1') {
    appendFileSync(${JSON.stringify(blocked)}, 'refused non-loopback socket\\n');
    throw new Error('test refused non-loopback socket');
  }
  return connect.apply(this, args);
};
`);
  Object.assign(world.world, { NODE_EXTRA_CA_CERTS: fixture.cert, NODE_OPTIONS: `--import=${guard}` });
  return { groupId, fastId, slowId };
}

for (const width of [1440, 390]) {
  test(`额度后台启动、按项推送、刷新失败与重连 ${width}`, async ({ browser }, testInfo) => {
    const world = await startWorld();
    const network = await quotaServer(world);
    const height = width === 390 ? 844 : 900;
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: width === 390,
      isMobile: width === 390, serviceWorkers: "block", reducedMotion: "no-preference",
      recordVideo: { dir: testInfo.outputDir, size: { width, height } } });
    try {
      const { groupId, fastId, slowId } = configureProviders(world, network);
      await world.cli("project", "add", world.project);
      await world.host();
      await world.online();
      await expect.poll(() => network.requests.length).toBe(2);
      expect((await world.cli("status")).active_workers).toBe(0);
      expect(world.inputs).toHaveLength(0);
      await prepareContext(context, world);
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const wire = await observeWire(page, world);
      await pairPage(page, world, wire);
      await startLiveSession(page, wire);
      const openStatus = async () => {
        if (width === 390) await page.getByRole("button", { name: "会话状态", exact: true }).click();
      };
      await openStatus();
      const region = page.getByRole("region", { name: "供应商额度", exact: true });
      const fast = region.locator(".pwa-provider-quota-item").filter({ hasText: FAST_NAME });
      const slow = region.locator(".pwa-provider-quota-item").filter({ hasText: SLOW_NAME });
      const refresh = region.getByRole("button", { name: "刷新额度", exact: true });
      const subscriptions = () => wire.sent.map(inner).flatMap(frame => {
        if (frame?.type !== "provider_manage") return [];
        const { data: operation } = providerOperationSchema.safeParse(frame.operation);
        return operation?.kind === "quotas" && operation.action === "subscribe" && operation.groupId === groupId
          ? [{ subscriptionId: operation.subscriptionId, channel: frame.channel_id }] : [];
      });
      const expectReplayedQuotas = async (previous: ReturnType<typeof subscriptions>) => {
        await expect.poll(() => subscriptions().length).toBeGreaterThan(previous.length);
        const current = subscriptions()[previous.length];
        expect(previous).not.toContainEqual(current);
        // 重连可能重放同一订阅；只看新通道最新一次 reset 之后的实际余额和错误。
        await expect.poll(() => {
          const updates = wire.received.map(inner).flatMap(frame => frame?.type === "provider_quota" &&
            frame.target_channel_id === current.channel && frame.subscription_id === current.subscriptionId && frame.group_id === groupId
            ? [providerQuotaEventSchema.parse(frame).update] : []);
          const batch = updates.slice(updates.findLastIndex(event => event.kind === "reset"));
          return [batch[0], ...[fastId, slowId].map(id => batch.findLast(event => event.kind === "item" && event.entry.id === id))];
        }).toMatchObject([
          { kind: "reset", ids: [fastId, slowId] },
          { kind: "item", entry: { id: fastId, value: { kind: "failed", reason: "rate_limited" } }, refreshing: false },
          { kind: "item", entry: { id: slowId, value: { kind: "sub2api", balance: 20 } }, refreshing: false },
        ]);
        await expect(fast.getByText("查询过于频繁", { exact: true })).toBeVisible();
        await expect(fast).not.toContainText("21.50 USD");
        await expect(slow).toContainText("20.00 USD");
        await expect(refresh).toBeEnabled();
        expect(network.requests).toHaveLength(4);
      };
      await expect(fast).toContainText("21.50 USD");
      await expect(slow).toContainText("正在查询…");
      expect(network.requests).toHaveLength(2);
      await region.scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath("quota-partial.png") });
      network.releaseSlow();
      await expect(slow).toContainText("8.50 USD");
      await expect(region.locator(".pwa-spin")).toHaveCount(0);

      network.beginRefresh();
      if (width === 390) await refresh.tap();
      else await refresh.click();
      await expect.poll(() => network.requests.length).toBe(4);
      await expect(slow).toContainText("20.00 USD");
      await expect(fast).toContainText("21.50 USD");
      await expect(refresh).toBeDisabled();
      await page.screenshot({ path: testInfo.outputPath("quota-refreshing.png") });
      network.releaseFast();
      // 同批失败保留最后成功金额，同时单独展示失败原因。
      await expect(fast.getByText("查询过于频繁", { exact: true })).toBeVisible();
      await expect(fast.locator(".pwa-provider-quota-summary")).toContainText("21.50 USD");
      await expect(slow).toContainText("20.00 USD");
      await expect(region.locator(".pwa-spin")).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath("quota-failed.png") });
      if (width === 390) {
        const beforeReopen = subscriptions();
        await page.keyboard.press("Escape");
        await expect(region).toBeHidden();
        await openStatus();
        await expectReplayedQuotas(beforeReopen);
      }
      const beforeReconnect = subscriptions();
      wire.disconnect();
      await expectReplayedQuotas(beforeReconnect);
      if (width === 390) await page.keyboard.press("Escape");
      await expect(composer(page)).toBeEditable();
      expect(network.connects.every((target) => target.startsWith(`${QUOTA_IP}:`) || target === network.modelDestination)).toBe(true);
      expect(existsSync(join(world.scratch, "quota-network-blocked.log"))).toBe(false);
      expect(JSON.stringify(wire.received.map(inner))).not.toContain(KEY_MARKER);
      expect(JSON.stringify(await context.storageState({ indexedDB: true }))).not.toContain(KEY_MARKER);
      expect(errors).toEqual([]);
    } finally {
      network.releaseSlow();
      network.releaseFast();
      await context.close();
      await world.cleanup();
      await network.close();
    }
  });
}
