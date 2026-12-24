import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render } from "vitest-browser-react";
import type { ProviderQuota } from "@pi-deck/protocol/control";
import type { QuotaChange, QuotaSnapshot } from "@/lib/pwa/display-snapshot";
import { ControlResponseError } from "@/lib/control/control-client";
import { PwaUiProvider } from "./pwa-ui-provider";
import { SessionStatusContent, type SessionStatusProps } from "./session-status";

const { openProjectQuota, clearProjectQuota, project } = vi.hoisted(() => {
  const project = vi.fn();
  return { openProjectQuota: vi.fn(() => project), project, clearProjectQuota: vi.fn(async () => {}) };
});
vi.mock("@/lib/pwa/project-quota", () => ({ openProjectQuota, clearProjectQuota }));

afterEach(async () => { await cleanup(); vi.clearAllMocks(); });

const quotaScope = { projectId: "project", groupId: "group", deviceId: "device", pairedAt: "paired" };
const wallet = (balance: number, id = "a", name = "Wallet"): ProviderQuota => ({ id, name, value: { kind: "deepseek", balances: [{ currency: "USD", balance }] } });
const history = (...entries: ProviderQuota[]): QuotaSnapshot => ({ projectId: "project", groupId: "group", batch: "0", rows: entries.map(entry => ({ id: entry.id, entry })) });
const failed: ProviderQuota = { ...wallet(0), value: { kind: "failed", reason: "timeout" } };
const rows = () => [...document.querySelectorAll(".pwa-provider-quota-item")].map(row => row.textContent);
function fixture() {
  const close = vi.fn();
  const subscribe = vi.fn<NonNullable<SessionStatusProps["quotaSource"]>["subscribe"]>(() => ({ close, async refresh() {} }));
  const quotaSource = { scope: "channel", subscribe };
  const content = (props: Partial<SessionStatusProps> = {}, visible = true) => <PwaUiProvider><div className="pwa-root"><SessionStatusContent quotaVisible={visible} status={{
    title: "Draft", view: { kind: "loading" }, preview: { quotaGroupId: "group" }, quotaOwner: "A", quotaSource, quotaScope, ...props,
  }} /></div></PwaUiProvider>;
  const update = () => subscribe.mock.calls.at(-1)![1];
  return { close, content, subscribe, update, reset: (...ids: string[]) => update()({ kind: "reset", ids }),
    item: (entry: ProviderQuota, refreshing = false) => update()({ kind: "item", entry, refreshing }) };
}

test("late history only fills pending members; reset name pairing and failure rules are per account", async () => {
  const f = fixture();
  const screen = await render(f.content());
  await expect.poll(() => f.subscribe.mock.calls.length).toBe(1);
  f.reset("c", "a", "b");
  f.item({ ...failed, id: "c" });
  f.item({ ...wallet(0, "a", "Renamed"), value: { kind: "pending" } });
  f.item(wallet(42, "b"));
  const quotaHistory = history(wallet(50), wallet(51, "b"), wallet(52, "c"), wallet(53, "removed"));
  await screen.rerender(f.content({ quotaHistory }));
  await expect.poll(rows).toEqual(["WalletQuery timed out", "Wallet50.00 USD", "Wallet42.00 USD"]);
  f.item(wallet(1, "a", "Renamed"), true);
  f.item({ ...failed, id: "b" });
  await expect.poll(rows).toEqual(["WalletQuery timed out", "Wallet50.00 USD", "Wallet42.00 USDQuery timed out"]);
  f.item({ ...failed, name: "Renamed" });
  f.reset("b", "a");
  f.item({ ...failed, id: "b" });
  await expect.poll(rows).toEqual(["WalletQuery timed out", "RenamedQuery timed out"]);
  f.reset();
  await screen.rerender(f.content({ quotaHistory: history(wallet(99)) }));
  expect(rows()).toEqual([]);
  f.reset("a");
  await expect.poll(rows).toEqual(["Checking quotas…"]);
  expect(f.subscribe).toHaveBeenCalledTimes(1);
});

test("launch hands off only real changes, preserves waiting amounts and never mixes equal-group owners", async () => {
  const f = fixture();
  const onQuota = vi.fn<(changes: readonly QuotaChange[]) => void>();
  const screen = await render(f.content({ quotaHistory: history(wallet(50), wallet(60, "b")) }));
  await expect.poll(() => f.subscribe.mock.calls.length).toBe(1);
  expect(openProjectQuota).toHaveBeenCalledExactlyOnceWith(quotaScope);
  const old = f.update();
  f.reset("a", "b");
  f.item(wallet(42));
  f.item(failed);
  f.item({ ...wallet(0, "b"), value: { kind: "pending" } });
  const changes = project.mock.calls.flatMap(([changes]) => changes as QuotaChange[]);
  expect(changes.map(change => change.update.kind)).toEqual(["reset", "item", "item"]);
  expect(changes.every(change => change.batch === changes[0].order)).toBe(true);
  expect(onQuota).not.toHaveBeenCalled();
  const live = { preview: undefined, view: { kind: "ready" as const, status: { context: null, branch: null, extensions: [], usage: {
    input: 0, output: 0, cache_read: 0, cache_write: 0, cost: 0, cache_hit_rate_session: null, cache_hit_rate_latest: null,
  } } }, providerBinding: { groupId: "group", stale: false }, onQuota };
  await screen.rerender(f.content(live));
  expect(onQuota).toHaveBeenCalledExactlyOnceWith(changes);
  expect(rows()).toEqual(["Wallet42.00 USDQuery timed out", "Wallet60.00 USD"]);
  expect(f.subscribe).toHaveBeenCalledTimes(1);
  expect(project.mock.calls.flatMap(([changes]) => changes)).toEqual(changes);
  // 正式会话写回时只有真实清单，不能因此丢掉仍未返回的预览占位。
  await screen.rerender(f.content({ ...live, quotaHistory: { ...history(), rows: [{ id: "a" }, { id: "b" }] } }));
  expect(rows()).toEqual(["Wallet42.00 USDQuery timed out", "Wallet60.00 USD"]);
  f.item({ ...failed, id: "b" });
  await expect.poll(rows).toEqual(["Wallet42.00 USDQuery timed out", "WalletQuery timed out"]);
  expect(onQuota).toHaveBeenCalledTimes(2);
  await screen.rerender(f.content({ ...live, quotaOwner: "B", quotaHistory: history(wallet(80)) }));
  expect(rows()).toEqual(["Wallet80.00 USD"]);
  await expect.poll(() => f.subscribe.mock.calls.length).toBe(2);
  old({ kind: "reset", ids: [] });
  expect(onQuota).toHaveBeenCalledTimes(2);
  expect(f.close).toHaveBeenCalledTimes(1);
  expect(rows()).toEqual(["Wallet80.00 USD"]);
});

test("configuration before ready needs a verified live binding and scope; saved binding never subscribes on its own", async () => {
  const f = fixture();
  const onQuota = vi.fn();
  const providerBinding = { groupId: "group", groupName: "Known group", stale: false };
  const saved = { model: "Known model", modelDisplay: { binding: providerBinding } };
  const loading = { preview: undefined, saved, quotaHistory: history(wallet(50)), onQuota };
  const screen = await render(f.content(loading));
  expect(rows()).toEqual(["Wallet50.00 USD"]);
  await screen.rerender(f.content({ ...loading, providerBinding, quotaScope: undefined }));
  await screen.rerender(f.content({ ...loading, providerBinding: { ...providerBinding, groupId: "other" } }));
  await screen.rerender(f.content({ ...loading, providerBinding: { ...providerBinding, stale: true } }));
  expect(f.subscribe).not.toHaveBeenCalled();
  await screen.rerender(f.content({ ...loading, providerBinding }));
  await expect.poll(() => f.subscribe.mock.calls.length).toBe(1);
  f.reset("a");
  f.item(wallet(42));
  await expect.poll(rows).toEqual(["Wallet42.00 USD"]);
  expect(onQuota).toHaveBeenCalledTimes(2);
  expect(document.querySelector(".pwa-session-status-time")).toBeNull();
  expect(f.subscribe).toHaveBeenCalledOnce();
  expect(f.close).not.toHaveBeenCalled();
  const previous = f.update();
  const quotaInvalidated = onQuota.mock.calls[1][0][0].order;
  await screen.rerender(f.content({ preview: undefined, saved: { ...saved, displayMeta: { pairedAt: 'paired', quotaInvalidated } }, providerBinding, onQuota }));
  expect(rows()).toEqual([]);
  previous({ kind: 'reset', ids: ['a'] });
  previous({ kind: 'item', entry: wallet(10), refreshing: false });
  expect(rows()).toEqual([]);
  expect(f.close).toHaveBeenCalledOnce();
  await expect.poll(() => f.subscribe.mock.calls.length).toBe(2);
  f.reset('a');
  f.item(wallet(12));
  await expect.poll(rows).toEqual(['Wallet12.00 USD']);
});

test("a mismatched launch and a return to the previous target cannot transfer or revive the first lease", async () => {
  const f = fixture();
  const onQuota = vi.fn();
  const screen = await render(f.content());
  await expect.poll(() => f.subscribe.mock.calls.length).toBe(1);
  const old = f.update();
  f.reset("a");
  f.item(wallet(42));
  await expect.poll(rows).toEqual(["Wallet42.00 USD"]);
  await screen.rerender(f.content({ quotaScope: { ...quotaScope, groupId: "other" }, preview: { quotaGroupId: "other" }, onQuota }));
  await expect.poll(() => f.subscribe.mock.calls.length).toBe(2);
  expect(rows()).toEqual([]);
  await screen.rerender(f.content({ onQuota }));
  await expect.poll(() => f.subscribe.mock.calls.length).toBe(3);
  old({ kind: "reset", ids: ["a"] });
  old({ kind: "item", entry: wallet(1), refreshing: false });
  expect(rows()).toEqual([]);
  expect(onQuota).not.toHaveBeenCalled();
  f.reset("a");
  f.item(wallet(35));
  expect(onQuota).toHaveBeenCalledTimes(2);
  expect(project).toHaveBeenCalledTimes(4);
});

test("read-only preview does not query, hidden callbacks expire and confirmed rejection drops history", async () => {
  const f = fixture();
  const quotaHistory = history(wallet(50));
  const screen = await render(f.content({ quotaHistory, quotaSource: undefined, quotaScope: undefined, preview: {} }));
  expect(rows()).toEqual(["Wallet50.00 USD"]);
  await expect.element(screen.getByRole("button", { name: "Refresh quotas" })).toBeDisabled();
  expect(openProjectQuota).not.toHaveBeenCalled();
  await screen.rerender(f.content({ quotaHistory }));
  await expect.poll(() => f.subscribe.mock.calls.length).toBe(1);
  f.reset("a");
  f.item(wallet(42));
  await screen.rerender(f.content({ quotaHistory }, false));
  f.item(wallet(1));
  expect(f.close).toHaveBeenCalledTimes(1);
  expect(rows()).toEqual(["Wallet42.00 USD"]);
  await screen.rerender(f.content({ quotaHistory }));
  await expect.poll(() => f.subscribe.mock.calls.length).toBe(2);
  expect(rows()).toEqual(["Wallet42.00 USD"]);
  f.subscribe.mock.calls[1][2](new ControlResponseError("unauthorized", "private"));
  await expect.poll(rows).toEqual([]);
  expect(clearProjectQuota).toHaveBeenCalledOnce();
  expect(f.close).toHaveBeenCalledTimes(2);
  expect(document.body.textContent).not.toContain("private");
});
