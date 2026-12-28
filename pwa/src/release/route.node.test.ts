import { expect, test, vi } from "vitest";
import type { ReleaseCatalog } from "@pi-air/protocol/release";
import { PROTOCOL_VERSION } from "@pi-air/protocol/outer";
import { customRelay, parseRoute, resolveRoute, routeUrl, savedRelay } from "./route";

const row = { version: "1.0.0", pwa: 1, host: 1, relay: 1, sha: "1".repeat(40) };
const relay = { id: 1, outer: PROTOCOL_VERSION, input: "a".repeat(64), imageSha256: "b".repeat(64) };
const catalog: ReleaseCatalog = {
  schema: 1, generation: 4, channels: { preview: [{ ...row, relay: 2 }, row], stable: [{ ...row, relay: 2 }] },
  builds: { pwa: [], host: [], relay: [relay, { ...relay, id: 2, outer: PROTOCOL_VERSION + 1 }] }, downloads: [],
};

test("旧代理路径原样直连，坏地址及冒充本机受管路由时停联而不是接管或阻止启动", () => {
  const site = "https://air.example.test";
  const old = "wss://old.example.test";
  for (const deploymentDefault of [old, `${old}/`]) {
    for (const value of [undefined, "", old, `${old}/`]) expect(savedRelay(value, deploymentDefault, site)).toBe("");
    expect(savedRelay(`${old}/custom/`, deploymentDefault, site)).toBe(`${old}/custom/`);
  }
  for (const value of [`${old}/path?x=1`, "https://custom.example/relay/", "ws://127.0.0.1:4000/custom"]) expect(savedRelay(value, old, site)).toBe(value);
  for (const value of ["wss://air.example.test/relay/2/", "ws://custom.test", "wss://user@custom.test", "invalid"]) expect(savedRelay(value, old, site)).toBeNull();
});

test("迁移只接管旧默认地址，固定地址不能冒充受管路由", () => {
  const old = "wss://air-relay.yefengr.cn";
  for (const value of [undefined, "", old, `${old}/`]) expect(customRelay(value, old)).toBe("");
  expect(customRelay("wss://example.test/", old)).toBe("wss://example.test");
  for (const value of ["wss://example.test/relay/1/", "wss://me@example.test", "ws://example.test", "wss://example.test?x"]) {
    expect(() => customRelay(value, old)).toThrow();
  }
  expect(routeUrl("https://example.test", 5)).toBe("wss://example.test/relay/5/");
  expect(() => routeUrl("http://example.test", 5)).toThrow();
});

test("按渠道过滤协议，切换前探测并拒绝低代和同代改写", async () => {
  const health = vi.fn(async () => true);
  const selected = await resolveRoute(catalog, "preview", undefined, health);
  expect(selected).toEqual({ generation: 4, id: 1 });
  expect(await resolveRoute(catalog, "stable", undefined, health)).toEqual({ generation: 4, id: null });
  await expect(resolveRoute(catalog, "preview", { generation: 4, id: 2 }, health)).rejects.toThrow("stale_route");
  await expect(resolveRoute(catalog, "preview", { generation: 5, id: 1 }, health)).rejects.toThrow("stale_route");
  expect(health).toHaveBeenCalledTimes(1);
  await expect(resolveRoute(catalog, "preview", undefined, async () => false)).rejects.toThrow("relay_unavailable");
  expect(parseRoute(JSON.stringify(selected))).toEqual(selected);
  expect(parseRoute('{"id":"https://example.test","generation":1}')).toBeUndefined();
});
