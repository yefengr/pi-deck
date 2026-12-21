import { afterEach, expect, test, vi } from "vitest";
import type { ProviderQuota, ProviderQuotaEvent } from "@pi-deck/protocol/control";
import { cleanup, render } from "vitest-browser-react";
import { renderPwa } from "@/test/browser/render";
import { setLanguagePreference } from "@/lib/i18n";
import type { SessionStatus } from "@pi-deck/protocol/session";
import type { SessionStatusView } from "@/lib/pwa/session-status";
import { SessionStatusContent, type SessionStatusProps } from "./session-status";
import { PwaUiProvider } from "./pwa-ui-provider";

type Extension = SessionStatus["extensions"][number];

const view = (extensions: Extension[] = [], level: "normal" | "high" = "normal"): SessionStatusView => ({ kind: "ready", status: {
  context: { tokens: level === "high" ? 156_000 : 84_000, window: 200_000, auto_compact: true, level },
  usage: { input: 1_200_000, output: 48_000, cache_read: 840_000, cache_write: 120_000, cost: 1.284, cache_hit_rate_session: 87.5, cache_hit_rate_latest: 92.4 },
  branch: "bugfix/261117-mobile-navigation-focus", extensions,
} });
const base = { title: "修复触屏导航焦点圈并恢复键盘焦点提示", deviceName: "MacBook Pro", cwd: "/workspace/pi-deck" };
const rect = (element: Element) => element.getBoundingClientRect();
const mobileRow = (text: string) => [...document.querySelectorAll<HTMLElement>(".pwa-session-status-content[data-mobile] .pwa-session-status-row")].find(row => row.textContent?.includes(text))!;

afterEach(async () => { await cleanup(); setLanguagePreference("system"); });

for (const mobile of [false, true]) test(`provider binding rows and expired state (mobile=${mobile})`, async () => {
  const binding = { groupId: 'a', groupName: 'Development', channel: 'Personal', imageAccount: 'Personal', stale: false };
  const content = (stale: boolean) => <PwaUiProvider><div className="pwa-root">
    <SessionStatusContent mobile={mobile} status={{ ...base, view: view(), providerBinding: { ...binding, stale }, providerChannel: "Codex · Personal", providerModel: "Atlas" }} />
  </div></PwaUiProvider>;
  const screen = await render(content(false));
  const rows = () => Array.from(document.querySelectorAll('.pwa-session-status-row'), row => row.textContent);
  expect(rows()).toEqual(expect.arrayContaining(['ChannelCodex · Personal', 'Image accountPersonal']));
  if (mobile) expect(rows()).toEqual(expect.arrayContaining(['GroupDevelopment', 'Current modelAtlas']));
  else {
    expect(rows()).toContain('ModelAtlas');
    await screen.getByRole('button', { name: 'Group Development' }).click();
  }
  await screen.rerender(content(true));
  if (mobile) expect(rows()).toContain('ChannelBinding expired. Select a group again.');
  else {
    await expect.element(screen.getByText('Binding expired. Reselect the group.')).toBeVisible();
    await expect.element(screen.getByText('Atlas')).toBeVisible();
    await expect.element(screen.getByRole('button', { name: 'Group Development' })).toHaveAttribute('aria-expanded', 'false');
  }
  expect(document.body.innerText).not.toContain('Personal');
});

test("quota results stay scoped to the current client, group and ready binding", async () => {
  const entry = (name: string): ProviderQuota => ({ id: "00000000-0000-4000-8000-000000000001", name, value: { kind: "deepseek", balances: [{ currency: "USD", balance: 4 }] } });
  const deliver = (update: (event: ProviderQuotaEvent["update"]) => void, name: string) => {
    const quota = entry(name);
    update({ kind: "reset", ids: [quota.id] });
    update({ kind: "item", entry: quota, refreshing: false });
  };
  const close = vi.fn();
  const handle = { close, async refresh() {} };
  const subscribe = vi.fn<NonNullable<SessionStatusProps["quotaSource"]>["subscribe"]>((_group, update) => {
    deliver(update, "Current quota");
    return handle;
  }).mockReturnValueOnce(handle).mockReturnValueOnce(handle).mockReturnValueOnce(handle);
  const firstSource = { scope: "client-1", subscribe };
  const secondSource = { scope: "client-2", subscribe };
  const content = (props: Partial<SessionStatusProps> = {}) => <PwaUiProvider><div className="pwa-root">
    <SessionStatusContent status={{ ...base, view: view(), providerBinding: { groupId: "a", stale: false }, quotaSource: firstSource, ...props }} />
  </div></PwaUiProvider>;
  const screen = await render(content());
  const groups = () => subscribe.mock.calls.map(([group]) => group);
  await expect.poll(groups).toEqual(["a"]);
  await screen.rerender(content({ quotaSource: secondSource }));
  await expect.poll(groups).toEqual(["a", "a"]);
  const binding = { groupId: "b", stale: false };
  await screen.rerender(content({ quotaSource: secondSource, providerBinding: binding }));
  await expect.poll(groups).toEqual(["a", "a", "b"]);
  expect(close).toHaveBeenCalledTimes(2);
  deliver(subscribe.mock.calls[0][1], "Old client");
  deliver(subscribe.mock.calls[1][1], "Old group");
  await screen.rerender(content({ quotaSource: secondSource, providerBinding: binding }));
  expect(screen.getByText("Old client").query()).toBeNull();
  expect(screen.getByText("Old group").query()).toBeNull();
  await screen.rerender(content({ quotaSource: secondSource, providerBinding: binding, view: { kind: "offline" } }));
  expect(close).toHaveBeenCalledTimes(3);
  deliver(subscribe.mock.calls[2][1], "Interrupted");
  expect(screen.getByText("Interrupted").query()).toBeNull();
  await screen.rerender(content({ quotaSource: secondSource, providerBinding: { ...binding, stale: true } }));
  expect(subscribe).toHaveBeenCalledTimes(3);
  await expect.element(screen.getByRole("region", { name: "Provider quotas" })).not.toBeInTheDocument();
  await screen.rerender(content({ quotaSource: secondSource, providerBinding: binding }));
  await expect.element(screen.getByText("Current quota")).toBeVisible();
  await screen.rerender(content({ quotaSource: secondSource, providerBinding: binding }));
  expect(subscribe).toHaveBeenCalledTimes(4);
});

test("desktop summaries keep the context gauge, warnings and branch visible with hairline separators", async () => {
  const screen = await renderPwa(<SessionStatusContent status={{ ...base, view: view([
    { key: "quota", label: "Quota", text: "82% used", tone: "warning", section: "usage" },
    { key: "ci", label: "CI", text: "Checks passed", section: "session" },
    { key: "todo", label: "Todo", text: "3 items" },
  ]) }} />);
  await expect.element(screen.getByText("82% used")).toBeVisible();
  expect(screen.getByText("82% used").element().closest("[inert]")).toBeNull();
  await expect.element(screen.getByText("Checks passed")).toBeVisible();
  await expect.element(screen.getByText("3 items")).toBeVisible();
  const blocks = [...document.querySelectorAll<HTMLElement>(".pwa-session-status-block")];
  expect(blocks.length).toBe(4);
  expect(parseFloat(getComputedStyle(blocks[1]).borderTopWidth)).toBeGreaterThan(0);
  const contextRow = screen.getByRole("button", { name: "Context 42.0%" }).element();
  expect(rect(contextRow).height).toBeGreaterThanOrEqual(44);
  expect(document.querySelector(".pwa-session-status-level")).toBeNull();
  const percent = contextRow.querySelector(".pwa-session-status-percent")!;
  const number = document.createRange();
  number.selectNode(percent.lastChild!);
  expect(Math.round(number.getBoundingClientRect().right)).toBe(Math.round(rect(contextRow).right));
  const meta = document.querySelector(".pwa-session-status-meta")!;
  expect(rect(meta).left).toBeCloseTo(rect(screen.getByText("Context").element()).left, 0);
  const branch = document.querySelector<HTMLElement>(".pwa-session-status-branch-row")!;
  expect(branch.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  expect(branch.querySelector(".pwa-sr-only")?.textContent).toBe("Branch");
});

test("context reminder uses the washed pill and only appears above the threshold", async () => {
  const screen = await renderPwa(<SessionStatusContent status={{ ...base, view: view([], "high") }} />);
  await screen.getByRole("button", { name: /Context/ }).click();
  await expect.element(screen.getByText("High")).toBeVisible();
  const tag = document.querySelector<HTMLElement>(".pwa-session-status-level")!;
  expect(tag.dataset.level).toBe("high");
  const probe = document.createElement("span");
  probe.style.background = "var(--pwa-running-wash)";
  tag.parentElement!.append(probe);
  expect(getComputedStyle(tag).backgroundColor).toBe(getComputedStyle(probe).backgroundColor);
  probe.remove();
});

test("desktop folds independently and keeps choices, not values, through a session handoff", async () => {
  setLanguagePreference("zh");
  const session = { ...base, view: view(), providerBinding: { groupId: "a", groupName: "开发", stale: false }, providerModel: "Atlas" };
  const content = (status: SessionStatusProps | "offline") => <PwaUiProvider><div className="pwa-root" style={{ width: 222 }}>
    <SessionStatusContent status={status} />
  </div></PwaUiProvider>;
  const screen = await render(content(session));
  const toggles = () => [...document.querySelectorAll<HTMLButtonElement>(".pwa-status-toggle")];
  const disclosure = () => toggles().map(button => {
    const panel = document.getElementById(button.getAttribute("aria-controls")!)!;
    return [button.getAttribute("aria-expanded"), panel.hasAttribute("inert") || !!panel.querySelector(":scope > [inert]")];
  });
  expect(disclosure()).toEqual([["true", false], ["false", true], ["true", false]]);
  expect(toggles().every(button => rect(button).height >= 44)).toBe(true);
  const context = screen.getByRole("button", { name: /上下文/ });
  const usage = screen.getByRole("button", { name: /用量.*1\.284/ });
  const group = screen.getByRole("button", { name: /分组.*开发/ });
  await usage.click();
  expect(disclosure()).toEqual([["true", false], ["true", false], ["true", false]]);
  for (const label of ["输入", "输出", "缓存读", "缓存写", "累计命中率", "上次命中率"]) {
    await expect.element(screen.getByText(label, { exact: true })).toBeVisible();
  }
  await context.click();
  await group.click();
  expect(disclosure()).toEqual([["false", true], ["true", false], ["false", true]]);
  await expect.element(screen.getByText("Atlas")).toBeVisible();
  await expect.element(screen.getByText("42.0%")).toBeVisible();
  await screen.rerender(content("offline"));
  expect(document.body.textContent).not.toContain("Atlas");
  await screen.rerender(content({ ...session, view: { kind: "loading" } }));
  expect(toggles()).toHaveLength(0);
  await screen.rerender(content({ ...session, providerModel: "Nova", view: view([], "high") }));
  expect(disclosure()).toEqual([["false", true], ["true", false], ["false", true]]);
  await expect.element(screen.getByText("Nova")).toBeVisible();
  await expect.element(screen.getByText("偏高")).toBeVisible();
  await usage.click();
  expect(disclosure()).toEqual([["false", true], ["false", true], ["false", true]]);
  await expect.element(screen.getByText("bugfix/261117-mobile-navigation-focus")).toBeVisible();
});

test("a new session shows zero cost and counts without inventing cache hit rates", async () => {
  const fresh: SessionStatusView = { kind: "ready", status: {
    context: { tokens: 0, window: 200_000, auto_compact: true, level: "normal" },
    usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, cost: 0, cache_hit_rate_session: null, cache_hit_rate_latest: null },
    branch: null, extensions: [],
  } };
  const screen = await renderPwa(<SessionStatusContent status={{ ...base, view: fresh }} />);
  await expect.element(screen.getByRole("button", { name: "Context 0.0%" })).toBeVisible();
  const usage = screen.getByRole("button", { name: /Usage.*0\.000/ });
  await expect.element(usage).toHaveAttribute("aria-expanded", "false");
  await usage.click();
  await expect.element(screen.getByText("Cache write")).toBeVisible();
  const panel = document.getElementById(usage.element().getAttribute("aria-controls")!)!;
  expect(Array.from(panel.querySelectorAll("dd"), node => node.textContent)).toEqual(["0", "0", "0", "0"]);
  expect(panel.textContent).not.toMatch(/hit rate/i);
});

test("mobile drawer groups keep 44px rows with inset separators and a right-aligned occupancy line", async () => {
  await renderPwa(<SessionStatusContent status={{ ...base, view: view() }} mobile />);
  expect(document.querySelector(".pwa-status-toggle")).toBeNull();
  await expect.poll(() => Boolean(document.querySelector(".pwa-session-status-context-row"))).toBe(true);
  const contextRow = document.querySelector<HTMLElement>(".pwa-session-status-context-row")!;
  const percent = contextRow.querySelector<HTMLElement>(".pwa-session-status-percent")!;
  expect(rect(contextRow).height).toBeGreaterThanOrEqual(43.5);
  expect(Math.round(rect(percent).right)).toBe(Math.round(rect(contextRow).right - 16));
  expect(Math.round(rect(contextRow.querySelector(".pwa-session-status-context-key")!).left)).toBe(Math.round(rect(contextRow).left + 16));
  const usageRow = [...document.querySelectorAll<HTMLElement>(".pwa-session-status-content[data-mobile] .pwa-session-status-row")].find(row => row.textContent?.includes("Output"))!;
  expect(Math.round(rect(usageRow.querySelector("dd")!).right)).toBe(Math.round(rect(usageRow).right - 16));
  const separator = getComputedStyle(usageRow, "::before");
  expect(parseFloat(separator.height)).toBeGreaterThan(0);
  expect(separator.left).toBe("16px");
});

test("mobile session block shows a bold wrapping name, muted device line and a single-line short path", async () => {
  await renderPwa(<SessionStatusContent status={{ ...base, title: `${base.title}，并确认移动端长标题完整换行显示`, view: view() }} mobile />);
  await expect.poll(() => Boolean(document.querySelector(".pwa-session-status-name"))).toBe(true);
  const name = document.querySelector<HTMLElement>(".pwa-session-status-name")!;
  const device = name.parentElement!.querySelector<HTMLElement>(".pwa-session-status-meta")!;
  expect(getComputedStyle(name).fontWeight).toBe("600");
  expect(name.scrollWidth).toBeLessThanOrEqual(name.clientWidth);
  expect(getComputedStyle(name).whiteSpace).toBe("normal");
  expect(device.textContent).toBe("MacBook Pro");
  expect(parseFloat(getComputedStyle(device).fontSize)).toBeLessThan(parseFloat(getComputedStyle(name).fontSize));
  const path = document.querySelector<HTMLTextAreaElement>(".pwa-session-status-path textarea")!;
  expect(path.rows).toBe(1);
  expect(rect(path).height).toBeLessThan(30);
});

test("a long working directory wraps inside the one-row field instead of guessed blank rows", async () => {
  await renderPwa(<div data-stage style={{ width: "320px" }}><SessionStatusContent status={{ ...base, cwd: "/workspace/pi-deck/pwa/src/components/pwa", view: view() }} mobile /></div>);
  await expect.poll(() => Boolean(document.querySelector(".pwa-session-status-path textarea"))).toBe(true);
  const path = document.querySelector<HTMLTextAreaElement>(".pwa-session-status-path textarea")!;
  expect(path.rows).toBe(1);
  expect(rect(path).height).toBeGreaterThan(30);
  expect(getComputedStyle(path).overflowWrap).toBe("anywhere");
});

test("mobile extension values share the row when they fit and move whole to a left-aligned second line when they do not", async () => {
  await renderPwa(<div data-stage style={{ width: "390px" }}>
    <SessionStatusContent mobile status={{ ...base, view: view([
      { key: "short", label: "Short", text: "OK" },
      { key: "long", label: "Long", text: "Checks passing on the release branch" },
    ]) }} />
  </div>);
  await expect.poll(() => Boolean(document.querySelector("[data-stage] .pwa-session-status-content"))).toBe(true);
  const stage = document.querySelector<HTMLElement>("[data-stage]")!;
  const longValue = mobileRow("Checks passing on the release branch").querySelector("dd")!;
  const longLabel = mobileRow("Checks passing on the release branch").querySelector("dt")!;
  expect(Math.round(rect(longValue).top)).toBe(Math.round(rect(longLabel).top));
  expect(Math.round(rect(longValue).right)).toBe(Math.round(rect(mobileRow("Checks passing on the release branch")).right - 16));
  stage.style.width = "200px";
  await expect.poll(() => Math.round(rect(longValue).top) > Math.round(rect(longLabel).top)).toBe(true);
  expect(Math.round(rect(longValue).left)).toBe(Math.round(rect(longLabel).left));
  const shortValue = mobileRow("Short").querySelector("dd")!;
  expect(Math.round(rect(shortValue).top)).toBe(Math.round(rect(mobileRow("Short").querySelector("dt")!).top));
  expect(Math.round(rect(shortValue).right)).toBe(Math.round(rect(mobileRow("Short")).right - 16));
  expect(shortValue.textContent).toBe("OK");
});
