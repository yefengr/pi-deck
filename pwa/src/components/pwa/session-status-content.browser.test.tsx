import { afterEach, expect, test, vi } from "vitest";
import type { ProviderQuota, ProviderQuotaEvent } from "@pi-deck/protocol/control";
import { cleanup, render } from "vitest-browser-react";
import { renderPwa } from "@/test/browser/render";
import { setLanguagePreference } from "@/lib/i18n";
import { page } from "vitest/browser";
import type { SessionStatus } from "@pi-deck/protocol/session";
import type { SessionStatusView } from "@/lib/pwa/session-status";
import type { TimelineSessionDetails } from "@/lib/pwa/timeline-store";
import { SessionStatusContent, sessionContextGauge, type SessionStatusProps } from "./session-status";
import { PwaUiProvider } from "./pwa-ui-provider";

type Extension = SessionStatus["extensions"][number];

const view = (extensions: Extension[] = [], level: "normal" | "high" = "normal"): SessionStatusView => ({ kind: "ready", status: {
  context: { tokens: level === "high" ? 156_000 : 84_000, window: 200_000, auto_compact: true, level },
  usage: { input: 1_200_000, output: 48_000, cache_read: 840_000, cache_write: 120_000, cost: 1.284, cache_hit_rate_session: 87.5, cache_hit_rate_latest: 92.4 },
  branch: "bugfix/261117-mobile-navigation-focus", extensions,
} });
const base = { title: "修复触屏导航焦点圈并恢复键盘焦点提示", deviceName: "MacBook Pro" };
const rect = (element: Element) => element.getBoundingClientRect();
const statusRow = (text: string) => [...document.querySelectorAll<HTMLElement>(".pwa-session-status-row")].find(row => row.textContent?.includes(text))!;

const savedAt = Date.UTC(2026, 11, 23, 4, 25);
function recordedDetails(): TimelineSessionDetails {
  const ready = view();
  if (ready.kind !== "ready") throw new Error("Expected ready fixture");
  return { model: "Atlas saved", thinking: "xhigh", lastStatus: {
    context: ready.status.context, usage: ready.status.usage, branch: "fix/saved-branch", updatedAt: savedAt,
  } };
}

for (const width of [390, 1280]) {
  test(`last confirmed values omit lifecycle text and live bindings at ${width}px`, async () => {
    await page.viewport(width, 900);
    const subscribe = vi.fn();
    const screen = await renderPwa(<SessionStatusContent status={{ ...base,
      view: { kind: "offline" }, saved: recordedDetails(),
      providerBinding: { groupId: "old", groupName: "Old provider group", stale: false },
      providerChannel: "Old channel", quotaSource: { scope: "old", subscribe },
    }} />);
    await expect.element(screen.getByText("Computer offline.")).not.toBeInTheDocument();
    await expect.element(screen.getByText("42.0%")).toBeVisible();
    await expect.element(screen.getByText("Atlas saved")).toBeVisible();
    await expect.element(screen.getByText("xhigh")).toBeVisible();
    await expect.element(screen.getByText("fix/saved-branch")).toBeVisible();
    const time = document.querySelector("time")!;
    expect(time.dateTime).toBe(new Date(savedAt).toISOString());
    expect(time.textContent).toMatch(/December \d+ \d+:\d{2} [AP]M/);
    expect(time.parentElement?.textContent).toBe(time.textContent);
    expect(time.parentElement?.hasAttribute("title")).toBe(false);
    await screen.getByRole("button", { name: /Usage/ }).click();
    await expect.element(screen.getByText("1.2M", { exact: true })).toBeVisible();
    expect(document.body.innerText).not.toMatch(/Old provider group|Old channel|CI|Checks passed/);
    expect(subscribe).not.toHaveBeenCalled();
  });

  test(`legacy details show only recorded values at ${width}px`, async () => {
    await page.viewport(width, 900);
    const screen = await renderPwa(<SessionStatusContent status={{ ...base,
      view: { kind: "offline" }, saved: { model: "Legacy model", thinking: "high" },
    }} />);
    await expect.element(screen.getByText("Legacy model")).toBeVisible();
    await expect.element(screen.getByText("high", { exact: true })).toBeVisible();
    expect(document.querySelector("time")).toBeNull();
    expect(document.body.innerText).not.toMatch(/\$0\.000|0\.0%|Not recorded|Status updated/);
    expect(document.querySelectorAll(".pwa-status-toggle")).toHaveLength(1);
    await expect.element(screen.getByRole("button", { name: "Model Legacy model" })).toBeVisible();
    expect([...document.querySelectorAll("dd")].map(node => node.textContent)).toEqual(["high"]);
  });

  test(`actual model, thinking and confirmation time do not require provider binding at ${width}px`, async () => {
    await page.viewport(width, 900);
    const ready = view();
    if (ready.kind !== "ready") throw new Error("Expected ready fixture");
    const screen = await renderPwa(<SessionStatusContent status={{ ...base, saved: recordedDetails(), view: {
      ...ready, updatedAt: savedAt + 60_000, status: { ...ready.status,
        model: { id: "actual", provider: "demo", name: "Actual model", reasoning: true, context_window: 200_000, vision: true },
        thinking_level: "low", context: null, branch: null,
      },
    } }} />);
    await expect.element(screen.getByText("Actual model")).toBeVisible();
    await expect.element(screen.getByText("low", { exact: true })).toBeVisible();
    expect(document.body.innerText).not.toMatch(/Atlas saved|fix\/saved-branch|42\.0%|xhigh/);
    expect(document.querySelector("time")?.dateTime).toBe(new Date(savedAt + 60_000).toISOString());
    expect(document.querySelector("time")?.parentElement?.textContent).not.toContain("Status updated");
  });
}

test("ready values do not borrow missing model or thinking fields from saved values or draft previews", async () => {
  const screen = await renderPwa(<SessionStatusContent status={{ ...base, view: view(), saved: recordedDetails(),
    preview: { model: "Draft model", thinking: "medium" },
  }} />);
  await expect.element(screen.getByText("42.0%")).toBeVisible();
  expect(document.body.innerText).not.toMatch(/Atlas saved|xhigh|Draft model|medium/);
  expect(screen.getByRole("button", { name: /^Model/ }).query()).toBeNull();
});

test("loading and failed subscriptions keep the same saved values and disclosure choices", async () => {
  const content = (kind: "loading" | "unavailable") => <PwaUiProvider><div className="pwa-root">
    <SessionStatusContent status={{ ...base, view: { kind }, saved: recordedDetails() }} />
  </div></PwaUiProvider>;
  const screen = await render(content("loading"));
  await expect.element(screen.getByText("Getting status…")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Atlas saved")).toBeVisible();
  await screen.getByRole("button", { name: /Usage/ }).click();
  await screen.rerender(content("unavailable"));
  await expect.element(screen.getByText("Status is temporarily unavailable.")).not.toBeInTheDocument();
  await expect.element(screen.getByText("1.2M", { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /Usage/ })).toHaveAttribute("aria-expanded", "true");
  expect(document.querySelector("time")?.dateTime).toBe(new Date(savedAt).toISOString());
});

afterEach(async () => { await cleanup(); setLanguagePreference("system"); await page.viewport(1280, 900); });

for (const width of [390, 1280]) test(`provider binding belongs to model details and retains the expired alert at ${width}px`, async () => {
  await page.viewport(width, 900);
  const binding = { groupId: 'a', groupName: 'Development', channel: 'Personal', imageAccount: 'Personal', stale: false };
  const content = (stale: boolean) => <PwaUiProvider><div className="pwa-root">
    <SessionStatusContent status={{ ...base, view: view(), providerBinding: { ...binding, stale }, providerChannel: "Codex · Personal", providerModel: "Atlas" }} />
  </div></PwaUiProvider>;
  const screen = await render(content(false));
  const rows = () => Array.from(document.querySelectorAll('.pwa-session-status-row'), row => row.textContent);
  expect(rows()).toEqual(expect.arrayContaining(['ChannelCodex · Personal', 'Image accountPersonal', 'GroupDevelopment']));
  expect(rows()).not.toContain("ModelAtlas");
  const toggle = screen.getByRole("button", { name: "Model Atlas" });
  await toggle.click();
  await screen.rerender(content(true));
  await expect.element(screen.getByText("Binding expired. Reselect the group.")).toBeVisible();
  await expect.element(screen.getByText("Atlas")).toBeVisible();
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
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

test("shared summaries keep the context gauge, scoped warnings and independent branch without separators", async () => {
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
  expect(blocks.length).toBe(3);
  expect(parseFloat(getComputedStyle(blocks[1]).borderTopWidth)).toBe(0);
  expect(blocks[2].textContent).toContain("Checks passed");
  const contextRow = screen.getByRole("button", { name: "Context 42.0%" }).element();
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
  const content = (status?: SessionStatusProps) => <PwaUiProvider><div className="pwa-root" style={{ width: 222 }}>
    <SessionStatusContent status={status} />
  </div></PwaUiProvider>;
  const screen = await render(content(session));
  const toggles = () => [...document.querySelectorAll<HTMLButtonElement>(".pwa-status-toggle")];
  const disclosure = () => toggles().map(button => {
    const panel = document.getElementById(button.getAttribute("aria-controls")!)!;
    return [button.getAttribute("aria-expanded"), panel.hasAttribute("inert") || !!panel.querySelector(":scope > [inert]")];
  });
  expect(disclosure()).toEqual([["true", false], ["false", true], ["true", false]]);
  expect(toggles()).toHaveLength(3);
  const context = screen.getByRole("button", { name: /上下文/ });
  const usage = screen.getByRole("button", { name: /用量.*1\.284/ });
  const group = screen.getByRole("button", { name: /模型.*Atlas/ });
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
  await screen.rerender(content());
  expect(document.body.textContent).not.toContain("Atlas");
  await screen.rerender(content({ ...session, view: { kind: "loading" } }));
  expect(toggles()).toHaveLength(0);
  await screen.rerender(content({ ...session, providerModel: "Nova", view: view([], "high") }));
  expect(disclosure()).toEqual([["false", true], ["true", false], ["false", true]]);
  await expect.element(screen.getByText("Nova")).toBeVisible();
  await expect.element(screen.getByText("偏高")).toBeVisible();
  await usage.click();
  expect(disclosure()).toEqual([["false", true], ["false", true], ["false", true]]);
  await expect.element(screen.getByRole("button", { name: "bugfix/261117-mobile-navigation-focus" })).toBeVisible();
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

test("narrow status uses the same disclosure structure and order as the desktop card", async () => {
  await page.viewport(390, 700);
  const screen = await renderPwa(<SessionStatusContent status={{ ...base, view: view(), providerModel: "Atlas" }} />);
  const toggles = [...document.querySelectorAll(".pwa-status-toggle")];
  expect(toggles.map(toggle => toggle.firstElementChild?.textContent)).toEqual(["Context", "Usage", "Model"]);
  expect(toggles.map(toggle => toggle.getAttribute("aria-expanded"))).toEqual(["true", "false", "true"]);
  expect(toggles[0].querySelectorAll("svg")).toHaveLength(1);
  expect(toggles[1].querySelectorAll("svg")).toHaveLength(0);
  expect(toggles[2].querySelectorAll("svg")).toHaveLength(0);
  await screen.getByRole("button", { name: /Usage/ }).click();
  await expect.element(screen.getByText("87.5%")).toBeVisible();
  const usage = statusRow("Output");
  expect(Math.round(rect(usage.querySelector("dd")!).right)).toBe(Math.round(rect(usage).right));
});

test("missing status leaves the shell blank rather than repeating the title and computer", async () => {
  await renderPwa(<div style={{ width: 248 }}><SessionStatusContent status={{ ...base, view: { kind: "offline" } }} /></div>);
  expect(document.querySelector(".pwa-session-status-content")?.textContent).toBe("");
  expect(document.querySelector("textarea")).toBeNull();
});

test("saved binding and unkeyed extensions replay without enabling quota operations", async () => {
  const subscribe = vi.fn();
  const recorded = recordedDetails();
  const saved = { ...recorded, modelDisplay: { binding: { groupId: "g", groupName: "Recorded group", stale: false,
    channel: "Recorded route", imageAccount: "Recorded image" } }, lastStatus: { ...recorded.lastStatus!, extensions: [
    { label: "CI", text: "Building" }, { label: "Rate", text: "Slow", section: "usage" as const, tone: "warning" as const },
    { label: "Progress", text: "3 / 5" },
  ] } };
  const screen = await renderPwa(<SessionStatusContent status={{ ...base, view: { kind: "offline" }, saved,
    providerChannel: "Codex · Recorded route", quotaSource: { scope: "stale", subscribe },
    quotaHistory: { projectId: "p", groupId: "g", batch: "b", rows: [{ id: "a", entry: {
      id: "a", name: "Wallet", value: { kind: "sub2api", balance: 50, currency: "USD" },
    } }] },
  }} />);
  for (const value of ["Recorded group", "Codex · Recorded route", "Recorded image", "Slow", "50.00 USD"]) {
    await expect.element(screen.getByText(value)).toBeVisible();
  }
  expect(document.querySelector(".pwa-session-status-static")?.textContent).toBe("CIBuildingProgress3 / 5");
  expect(statusRow("Slow").querySelector("dd")).toHaveAttribute("data-tone", "warning");
  await expect.element(screen.getByRole("button", { name: "Refresh quotas" })).toBeDisabled();
  expect(subscribe).not.toHaveBeenCalled();
});

test("launch preview uses the model group without making up other fields or a time", async () => {
  const screen = await renderPwa(<SessionStatusContent status={{ ...base, view: { kind: "loading" }, preview: { model: "Atlas", thinking: "medium" } }} />);
  const model = screen.getByRole("button", { name: "Model Atlas" });
  await expect.element(model).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("medium")).toBeVisible();
  expect(document.querySelectorAll(".pwa-status-toggle")).toHaveLength(1);
  expect(document.querySelector("time")).toBeNull();
  expect(document.querySelector(".pwa-session-status-content")?.textContent).not.toMatch(/Status|Getting|Not recorded|0\.000/);
  await model.click();
  expect(document.getElementById(model.element().getAttribute("aria-controls")!)?.hasAttribute("inert")).toBe(true);
});

test("preview alone owns provisional values and the same quota subtree survives actual binding", async () => {
  const wallet: ProviderQuota = { id: "demo", name: "Quota wallet", value: { kind: "deepseek", balances: [{ currency: "USD", balance: 19 }] } };
  const close = vi.fn();
  const subscribe = vi.fn<NonNullable<SessionStatusProps["quotaSource"]>["subscribe"]>((_group, deliver) => {
    deliver({ kind: "reset", ids: [wallet.id] });
    deliver({ kind: "item", entry: wallet, refreshing: false });
    return { close, refresh: async () => {} };
  });
  const preview: SessionStatusProps = { ...base, view: { kind: "loading" }, saved: recordedDetails(),
    preview: { model: "Draft model", thinking: "medium", groupName: "Draft group", channel: "Draft channel", imageAccount: "Draft image", branch: "draft-branch", quotaGroupId: "current" },
    providerBinding: { groupId: "old", groupName: "Old group", stale: true }, quotaSource: { scope: "client", subscribe },
  };
  const content = (status: SessionStatusProps) => <PwaUiProvider><div className="pwa-root"><SessionStatusContent status={status} /></div></PwaUiProvider>;
  const screen = await render(content(preview));
  expect(sessionContextGauge(preview).label).toBeUndefined();
  await expect.element(screen.getByText("Draft image")).toBeVisible();
  await expect.element(screen.getByText("draft-branch")).toBeVisible();
  expect(document.body.innerText).not.toMatch(/Atlas saved|Old group|xhigh|Binding expired|42\.0%/);
  const quota = screen.getByRole("region", { name: "Provider quotas" });
  const refresh = quota.getByRole("button", { name: "Refresh quotas" });
  await expect.element(refresh).not.toBeDisabled();
  const quotaNode = quota.element();
  const button = refresh.element() as HTMLButtonElement;
  button.focus();
  const ready = view();
  if (ready.kind !== "ready") throw new Error("Expected ready fixture");
  await screen.rerender(content({ ...preview, view: { ...ready, updatedAt: savedAt },
    providerBinding: { groupId: "current", groupName: "Bound group", stale: false }, providerModel: "Actual model",
  }));
  await expect.element(screen.getByText("Bound group")).toBeVisible();
  await expect.element(screen.getByText("42.0%")).toBeVisible();
  expect(quota.element()).toBe(quotaNode);
  expect(document.activeElement).toBe(button);
  expect(subscribe.mock.calls.map(([group]) => group)).toEqual(["current"]);
  expect(close).not.toHaveBeenCalled();
  expect(document.body.innerText).not.toMatch(/Draft model|Draft group|Draft channel|Draft image|draft-branch|medium/);
});

test("Chinese confirmation time is the last line with full month and day, and no prefix or tooltip", async () => {
  setLanguagePreference("zh");
  const statusView = view();
  if (statusView.kind !== "ready") throw new Error("Expected ready fixture");
  const confirmed = new Date(2026, 11, 23, 13, 25, 48);
  await renderPwa(<SessionStatusContent status={{ ...base, view: { ...statusView, updatedAt: confirmed.getTime() } }} />);
  const time = document.querySelector("time")!;
  expect(time.dateTime).toBe(confirmed.toISOString());
  expect(time.textContent).toBe("12月23日 13:25");
  expect(time.closest("[title]")).toBeNull();
  expect(time.parentElement?.textContent).toBe(time.textContent);
  const confirmation = time.closest(".pwa-collapse");
  expect(confirmation?.previousElementSibling?.classList.contains("pwa-session-status-branch-row")).toBe(true);
  expect(confirmation?.nextElementSibling).toBeNull();
});

test("extension values share the row when they fit and move whole to a left-aligned second line when they do not", async () => {
  await renderPwa(<div data-stage style={{ width: "390px" }}>
    <SessionStatusContent status={{ ...base, view: view([
      { key: "short", label: "Short", text: "OK" },
      { key: "long", label: "Long", text: "Checks passing on the release branch" },
    ]) }} />
  </div>);
  await expect.poll(() => Boolean(document.querySelector("[data-stage] .pwa-session-status-content"))).toBe(true);
  const stage = document.querySelector<HTMLElement>("[data-stage]")!;
  const longValue = statusRow("Checks passing on the release branch").querySelector("dd")!;
  const longLabel = statusRow("Checks passing on the release branch").querySelector("dt")!;
  expect(Math.round(rect(longValue).top)).toBe(Math.round(rect(longLabel).top));
  expect(Math.round(rect(longValue).right)).toBe(Math.round(rect(statusRow("Checks passing on the release branch")).right));
  stage.style.width = "170px";
  await expect.poll(() => Math.round(rect(longValue).top) > Math.round(rect(longLabel).top)).toBe(true);
  expect(Math.round(rect(longValue).left)).toBe(Math.round(rect(longLabel).left));
  const shortValue = statusRow("Short").querySelector("dd")!;
  expect(Math.round(rect(shortValue).top)).toBe(Math.round(rect(statusRow("Short").querySelector("dt")!).top));
  expect(Math.round(rect(shortValue).right)).toBe(Math.round(rect(statusRow("Short")).right));
  expect(shortValue.textContent).toBe("OK");
});
