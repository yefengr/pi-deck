import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAppUpdateGuard } from "../lib/pwa/update-guard";
import { createReleaseBoot } from "./boot";
import type { ReleaseRuntime } from "./runtime";
import { APP_UPDATE_BLOCKED, APP_UPDATE_RETRY } from "./worker-update-protocol";
import type { Selection } from "./store";

const mocks = vi.hoisted(() => ({
  download: vi.fn(async () => ({ html: "entry", files: new Map() })),
  commit: vi.fn(async (_previous: unknown, _next: unknown, assertSafe?: () => void) => { assertSafe?.(); }),
  release: {
    channels: { stable: [{ version: "1.0.1", pwa: 2, host: 2 }], preview: [] },
    builds: { pwa: [{ id: 2, cache: 1, indexSha256: "index" }] },
  },
}));
vi.mock("@pi-air/protocol/release", () => ({ decodeCatalog: () => mocks.release }));
vi.mock("./resources", () => ({
  downloadBundle: mocks.download, readCatalogText: async () => "catalog", readCachedBundle: async () => undefined,
  markConfirmed: async () => {},
}));
vi.mock("./store", () => ({ commitSelection: mocks.commit, holdSelection: async () => {} }));
vi.mock("./legacy", async importOriginal => ({ ...await importOriginal<typeof import("./legacy")>(), initShell: () => ({ offlineReady: async () => false }) }));

const selection: Selection = {
  channel: "stable", version: "1.0.0", pwa: 1, host: 1, cache: 1,
  indexSha256: "legacy-index", generation: 1, cacheName: "pi-air-release-build-1-old",
};

function harness() {
  const reload = vi.fn();
  const page = { location: { origin: "http://127.0.0.1", reload }, fetch: vi.fn(), __PI_AIR_RELEASE__: undefined as ReleaseRuntime | undefined };
  const container = { controller: null as unknown };
  const document = {
    createElement: () => ({ content: { querySelector: (selector: string) => selector !== "base", querySelectorAll: () => [] } }),
    open: vi.fn(), write: vi.fn(), close: vi.fn(),
  };
  vi.stubGlobal("window", page);
  vi.stubGlobal("navigator", { serviceWorker: container });
  vi.stubGlobal("document", document);
  const safe = vi.fn(() => true);
  const reopen = vi.fn();
  const guard = createAppUpdateGuard(undefined, reopen);
  guard.register(safe);
  return { page, container, reload, safe, guard, reopen, boot: createReleaseBoot() };
}

beforeEach(() => { mocks.commit.mockClear(); mocks.download.mockClear(); });
afterEach(() => { vi.unstubAllGlobals(); });

it("rechecks live work after resources are prepared, without committing a blocked version selection", async () => {
  const h = harness();
  mocks.download.mockImplementationOnce(async () => {
    h.safe.mockReturnValue(false);
    return { html: "entry", files: new Map() };
  });
  await expect(h.boot.switchVersion(selection, "stable", "1.0.1", h.guard)).rejects.toThrow(APP_UPDATE_BLOCKED);
  expect(mocks.commit).not.toHaveBeenCalled();
  expect(h.reload).not.toHaveBeenCalled();
});

it("keeps handoff exclusive through the storage assertion and never reloads after failed commit", async () => {
  const h = harness();
  mocks.commit.mockImplementationOnce(async (_previous, _next, assertSafe) => {
    expect(h.guard.isHandingOff()).toBe(true);
    h.safe.mockReturnValue(false);
    assertSafe?.();
  });
  await expect(h.boot.switchVersion(selection, "stable", "1.0.1", h.guard)).rejects.toThrow(APP_UPDATE_BLOCKED);
  expect(h.guard.isHandingOff()).toBe(false);
  expect(h.reload).not.toHaveBeenCalled();
});

it.each(['busy', 'changed', 'reload failed'])('requires reopening and keeps the old page locked after commit: %s', async cause => {
  const h = harness();
  mocks.commit.mockImplementationOnce(async (_previous, _next, assertSafe) => {
    assertSafe?.();
    if (cause === 'busy') h.safe.mockReturnValue(false);
    if (cause === 'changed') h.container.controller = {};
    if (cause === 'reload failed') h.reload.mockImplementation(() => { throw new Error('reload'); });
  });
  await expect(h.boot.switchVersion(selection, 'stable', '1.0.1', h.guard)).rejects.toThrow(APP_UPDATE_RETRY);
  expect(h.reopen).toHaveBeenCalledOnce();
  expect(h.guard.isHandingOff()).toBe(true);
  expect(h.reload).toHaveBeenCalledTimes(cause === 'reload failed' ? 1 : 0);
  await expect(h.boot.switchVersion(selection, 'stable', '1.0.1', h.guard)).rejects.toThrow(APP_UPDATE_BLOCKED);
  expect(mocks.commit).toHaveBeenCalledOnce();
});

it("rejects a controller change during resource preparation", async () => {
  const h = harness();
  mocks.download.mockImplementationOnce(async () => {
    h.container.controller = {};
    return { html: "entry", files: new Map() };
  });
  await expect(h.boot.switchVersion(selection, "stable", "1.0.1", h.guard)).rejects.toThrow(APP_UPDATE_RETRY);
  expect(mocks.commit).not.toHaveBeenCalled();
  expect(h.reload).not.toHaveBeenCalled();
});

it("exposes the guarded select capability without breaking the two-argument historical path", async () => {
  const h = harness();
  await h.boot.bootSelection(selection);
  const runtime = h.page.__PI_AIR_RELEASE__!;
  expect(runtime.guardedSelect).toBe(true);
  h.safe.mockReturnValue(false);
  await expect(runtime.select("stable", "1.0.1", h.guard)).rejects.toThrow(APP_UPDATE_BLOCKED);
  expect(mocks.commit).not.toHaveBeenCalled();
  await runtime.select("stable", "1.0.1");
  expect(mocks.commit).toHaveBeenCalledWith(selection, expect.objectContaining({ version: "1.0.1" }), undefined);
  expect(h.reload).toHaveBeenCalledOnce();
});
