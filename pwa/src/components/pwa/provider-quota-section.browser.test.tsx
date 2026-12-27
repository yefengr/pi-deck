import { useState, type ComponentProps } from "react";
import { QuotaTransportDisconnected } from "@/lib/control/provider-quota-subscription";
import { afterEach, expect, test, vi } from "vitest";
import { cleanup } from "vitest-browser-react";
import type { ProviderQuota, ProviderQuotaEvent } from "@pi-air/protocol/control";
import { renderPwa } from "@/test/browser/render";
import { enableTouch, resetTouch } from "@/test/browser/swipe";
import { setLanguagePreference } from "@/lib/i18n";
import { FINE_POINTER_QUERY } from "@/lib/ui/viewport-queries";
import { ProviderQuotaSection as QuotaSection } from "./provider-quota-section";
import { useProviderQuota, type ProviderQuotaSource } from "./provider-quota";

function ProviderQuotaSection({ groupId, subscribe, ...props }: Omit<ComponentProps<typeof QuotaSection>, "quota"> & {
  groupId: string; subscribe: ProviderQuotaSource["subscribe"];
}) {
  const quota = useProviderQuota({ groupId, source: { scope: "test", subscribe } }, props.active);
  return <QuotaSection {...props} quota={quota} />;
}

const id = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const entry = (index: number, name: string, value: ProviderQuota["value"]): ProviderQuota => ({ id: id(index), name, value });
const resetAt = Date.UTC(2026, 11, 18, 10);
const codex = entry(1, "Shared name", { kind: "codex", plan: "Plus", windows: [{ windowSeconds: 18_000, remainingPercent: 72.5, resetAt }] });
const imageOnly = entry(2, "Shared name", { kind: "codex", windows: [{ windowSeconds: 604_800, remainingPercent: 5 }, { windowSeconds: 5_400, remainingPercent: 83 }] });
const deepseek = entry(3, "DeepSeek", { kind: "deepseek", balances: [{ currency: "CNY", balance: 0 }, { currency: "USD", balance: 3.25 }] });
const sub2api = entry(4, "Relay", { kind: "sub2api", plan: "Developer", currency: "USD", balance: 35.2, remaining: 10, limits: [{ period: "month", used: 64.8, total: 100 }] });
const unlimited = entry(5, "Other relay", { kind: "sub2api", plan: "Unlimited" });

type Update = ProviderQuotaEvent["update"];
function quotaFixture(initial?: ProviderQuota[]) {
  let update: (event: Update) => void;
  let error: (error: unknown) => void;
  const item = (entry: ProviderQuota, refreshing = false) => update({ kind: "item", entry, refreshing });
  const refresh = vi.fn(async () => {});
  const subscribe = vi.fn<ProviderQuotaSource["subscribe"]>((_groupId, onUpdate, onError) => {
    update = onUpdate;
    error = onError;
    if (initial) {
      update({ kind: "reset", ids: initial.map(({ id }) => id) });
      initial.forEach((entry) => item(entry));
    }
    return { close() {}, refresh };
  });
  return { subscribe, refresh, item, reset: (...ids: string[]) => update({ kind: "reset", ids }),
    disconnect: () => error(new QuotaTransportDisconnected()), fail: () => error(new Error("private details")) };
}
const items = () => Array.from(document.querySelectorAll(".pwa-provider-quota-item"));
const alerts = () => Array.from(document.querySelectorAll(".pwa-provider-quota-alerts li"))
  .filter(row => row.closest(".pwa-collapse")?.hasAttribute("data-open")).map(row => row.textContent);

const quotaRowGap = 4;
const refreshEdgeInset = 2;

function refreshBounds(button: Element) {
  // 依据设计按输入能力推导；Linux Chromium 关闭触控模拟后可能仍报告粗指针。
  const fineOnly = matchMedia(FINE_POINTER_QUERY).matches && !matchMedia("(any-pointer: coarse)").matches;
  const size = fineOnly ? 24 : 28;
  const box = button.getBoundingClientRect();
  expect(box.width).toBe(size);
  expect(box.height).toBe(size);
  return box;
}

function headingGridOffset(heading: DOMRect, refresh: DOMRect) {
  // 按钮借用上下各 4px；剩余高度若超过标题单行高度，居中标题会产生亚像素偏移。
  return Math.max(0, refresh.height - 2 * quotaRowGap - heading.height) / 2;
}

function renderFoldableQuota(source: ReturnType<typeof quotaFixture>, onFillingChange?: (filling: boolean) => void) {
  function FoldableQuota() {
    const [collapsed, setCollapsed] = useState(false);
    return <>
      <button type="button" onClick={() => setCollapsed((value) => !value)}>Toggle fold</button>
      <ProviderQuotaSection groupId={id(10)} subscribe={source.subscribe} active collapsed={collapsed} onFillingChange={onFillingChange} />
    </>;
  }
  return renderPwa(<FoldableQuota />);
}

afterEach(async () => { await cleanup(); setLanguagePreference("system"); });

test("shows separate account IDs, actual Codex windows, multiple currencies and plan-only responses", async () => {
  const { subscribe } = quotaFixture([codex, imageOnly, deepseek, sub2api, unlimited]);
  const screen = await renderPwa(<ProviderQuotaSection groupId={id(10)} subscribe={subscribe} active />);
  await expect.element(screen.getByRole("region", { name: "Provider quotas" }).getByRole("heading", { name: "Quotas" })).toBeVisible();
  await expect.poll(() => items().length).toBe(5);
  expect(alerts()).toEqual([]);
  const [first, second, balances, plan, noAmounts] = items();
  expect(first.textContent).toContain("Shared name");
  expect(first.textContent).toContain("Codex · Plus");
  expect(first.textContent).toContain("5 hours");
  expect(first.textContent).toContain("72.5%");
  expect(first.textContent).not.toContain("Weekly");
  expect(first.querySelector("time")?.dateTime).toBe(new Date(resetAt).toISOString());
  expect(first.querySelector("time")?.parentElement?.textContent).toMatch(/^Resets .*Dec /);
  expect(second.textContent).toContain("Shared name");
  expect(second.textContent).toContain("Weekly5%");
  expect(second.textContent).toContain("90 minutes83%");
  expect(second.querySelector("time")).toBeNull();
  expect(second.querySelector(".pwa-provider-quota-meter")?.hasAttribute("data-low")).toBe(true);
  expect(balances.textContent).toBe("DeepSeekCNY0.00USD3.25");
  expect(plan.textContent).toContain("35.20 USD");
  expect(plan.textContent).toContain("Developer");
  expect(plan.textContent).toContain("Available10.00 USD");
  expect(plan.textContent).toContain("Monthly · Used64.80 / 100.00 USD");
  expect(noAmounts.textContent).toBe("Other relayUnlimited");
  const refreshButton = screen.getByRole("button", { name: "Refresh quotas" }).element();
  const box = refreshBounds(refreshButton);
  const heading = screen.getByRole("heading", { name: "Quotas" }).element().getBoundingClientRect();
  const account = first.querySelector(".pwa-provider-quota-summary")!;
  const accountBounds = account.getBoundingClientRect();
  const meter = first.querySelector(".pwa-provider-quota-meter")!.getBoundingClientRect();
  expect(meter.height).toBe(3);
  expect(heading.top + heading.height / 2).toBeCloseTo(box.top + box.height / 2, 0);
  expect(accountBounds.top - heading.bottom).toBeCloseTo(quotaRowGap + headingGridOffset(heading, box), 1);
  expect(accountBounds.top).toBeGreaterThanOrEqual(box.bottom);
  expect(account.lastElementChild!.getBoundingClientRect().right).toBeCloseTo(meter.right, 0);
  // 检查实际热区的中心和四边中点，不采样圆角外部。
  const center = box.width / 2;
  const insideFarEdge = box.width - refreshEdgeInset;
  for (const [x, y] of [[center, center], [center, refreshEdgeInset], [refreshEdgeInset, center], [insideFarEdge, center], [center, insideFarEdge]]) {
    expect(document.elementFromPoint(box.left + x, box.top + y)?.closest("button")).toBe(refreshButton);
  }
  expect(refreshButton.hasAttribute("title")).toBe(false);
  expect(subscribe).toHaveBeenCalledExactlyOnceWith(id(10), expect.any(Function), expect.any(Function));
});

test("balances, accounts and quota values use the same secondary text except for low quota", async () => {
  const { subscribe } = quotaFixture([codex, imageOnly, deepseek, sub2api]);
  const screen = await renderPwa(<ProviderQuotaSection groupId={id(10)} subscribe={subscribe} active />);
  await expect.poll(() => items().length).toBe(4);
  const heading = screen.getByRole("heading", { name: "Quotas" }).element();
  const normal = getComputedStyle(heading).color;
  expect(normal).not.toBe(getComputedStyle(heading.closest(".pwa-root")!).color);
  for (const text of ["Quotas", "DeepSeek", "Codex · Plus", "72.5% left", "3.25", "10.00 USD", "64.80 / 100.00 USD"]) {
    const style = getComputedStyle(screen.getByText(text, { exact: true }).element());
    expect(style.color, text).toBe(normal);
    expect(style.fontWeight, text).toBe("400");
  }
  expect(getComputedStyle(screen.getByText("5% left", { exact: true }).element()).color).not.toBe(normal);
});

for (const language of ["en", "zh"] as const) {
  const zh = language === "zh";
  test(`uses shared compact copy without changing the region name, plan or reset dates (${language})`, async () => {
    setLanguagePreference(language);
    const year = new Date().getFullYear();
    const thisYear = new Date(year, 11, 27, 10, 29);
    const nextYear = new Date(year + 1, 0, 2, 14, 5);
    const source = quotaFixture([entry(21, "Studio", { kind: "codex", plan: "Pro PLUS", windows: [
      { windowSeconds: 18_000, remainingPercent: 16, resetAt: thisYear.getTime() },
      { windowSeconds: 604_800, remainingPercent: 84, resetAt: nextYear.getTime() },
    ] }), imageOnly]);
    const screen = await renderPwa(<ProviderQuotaSection groupId={id(10)} subscribe={source.subscribe} active />);
    const section = screen.getByRole("region", { name: zh ? "供应商额度" : "Provider quotas" });
    await expect.element(section.getByRole("heading", { name: zh ? "额度" : "Quotas", exact: true })).toBeVisible();
    await expect.element(section.getByText("Codex · Pro PLUS", { exact: true })).toBeVisible();
    await expect.element(section.getByText(zh ? "Codex 订阅" : "Codex subscription", { exact: true })).toBeVisible();
    const times = Array.from(section.element().querySelectorAll("time"));
    expect(times.map((time) => time.dateTime)).toEqual([thisYear.toISOString(), nextYear.toISOString()]);
    expect(times.map((time) => time.parentElement?.textContent?.replace(/\s+/g, " "))).toEqual(zh
      ? ["12/27 10:29 重置", `${year + 1}/1/2 14:05 重置`]
      : ["Resets Dec 27, 10:29 AM", `Resets Jan 2, ${year + 1}, 2:05 PM`]);
    refreshBounds(section.getByRole("button", { name: zh ? "刷新额度" : "Refresh quotas" }).element());
  });

  test(`shows only low quota windows by account and keeps live values through a desktop fold (${language})`, async () => {
    setLanguagePreference(language);
    const studio = entry(21, "Studio", { kind: "codex", windows: [
      { windowSeconds: 18_000, remainingPercent: 16 }, { windowSeconds: 604_800, remainingPercent: 8 },
    ] });
    const atlas = entry(22, "Atlas", { kind: "codex", windows: [
      { windowSeconds: 18_000, remainingPercent: 20 }, { windowSeconds: 604_800, remainingPercent: 11 },
    ] });
    const source = quotaFixture([studio, atlas, deepseek]);
    const screen = await renderFoldableQuota(source);
    const toggle = screen.getByRole("button", { name: "Toggle fold" });
    const provider = screen.getByRole("region", { name: zh ? "供应商额度" : "Provider quotas" });
    await expect.element(provider.getByText("Studio")).toBeVisible();
    const section = provider.element();
    const detailsFold = section.closest(".pwa-collapse")!;
    const alertsFold = detailsFold.nextElementSibling!;
    await toggle.click();
    expect(detailsFold).toHaveAttribute("inert");
    await expect.poll(() => detailsFold.getBoundingClientRect().height).toBe(0);
    const studioAlert = document.querySelector(".pwa-provider-quota-alert")!;
    expect(studioAlert).toBeVisible();
    expect(studioAlert.textContent).toBe(zh ? "Studio · 5 小时剩余 16%；每周剩余 8%" : "Studio · 5 hours: 16% left; Weekly: 8% left");
    expect(alerts()).toEqual(zh ? ["Studio · 5 小时剩余 16%；每周剩余 8%", "Atlas · 每周剩余 11%"]
      : ["Studio · 5 hours: 16% left; Weekly: 8% left", "Atlas · Weekly: 11% left"]);
    expect(alertsFold).not.toHaveAttribute("inert");
    expect(source.refresh).not.toHaveBeenCalled();

    source.item({ ...studio, value: { kind: "codex", windows: [{ windowSeconds: 18_000, remainingPercent: 91 }] } });
    source.item({ ...atlas, value: { kind: "codex", windows: [{ windowSeconds: 604_800, remainingPercent: 20 }] } });
    await expect.poll(alerts).toEqual([]);
    await expect.poll(() => alertsFold.getBoundingClientRect().height).toBe(0);
    await toggle.click();
    await expect.element(provider.getByText(zh ? "剩余 91%" : "91% left", { exact: true })).toBeVisible();
    expect(provider.element()).toBe(section);
    expect(source.subscribe).toHaveBeenCalledTimes(1);
  });

  test(`formats all monetary values to two decimal places without changing source values (${language})`, async () => {
    setLanguagePreference(language);
    const entries = [
      entry(21, "Single", { kind: "deepseek", balances: [{ currency: "CNY", balance: 12.34567 }] }),
      entry(22, "Multi", { kind: "deepseek", balances: [{ currency: "USD", balance: 0 }, { currency: "CNY", balance: 36.5 }] }),
      entry(23, "Wallet", { kind: "sub2api", currency: "USD", balance: 123.456789, remaining: 10, limits: [{ period: "month", used: 64.8, total: 100 }] }),
      entry(24, "Debt", { kind: "sub2api", currency: "USD", balance: -0.00876543 }),
      codex,
    ];
    const original = structuredClone(entries);
    const source = quotaFixture(entries);
    await renderPwa(<ProviderQuotaSection groupId={id(10)} subscribe={source.subscribe} active />);
    await expect.poll(() => items().length).toBe(entries.length);
    const [single, multi, wallet, debt, account] = items();
    expect(single.textContent).toContain("12.35 CNY");
    expect(multi.textContent).toBe("MultiUSD0.00CNY36.50");
    expect(wallet.textContent).toContain("123.46 USD");
    expect(wallet.textContent).toContain("10.00 USD");
    expect(wallet.textContent).toContain("64.80 / 100.00 USD");
    expect(debt.textContent).toContain("-0.01 USD");
    expect(account.textContent).toContain("72.5%");
    expect(account.querySelector("time")?.dateTime).toBe(new Date(resetAt).toISOString());
    expect(entries).toEqual(original);
  });
}

test("shows pending rows in reset order and keeps the fast result while the slow row has no value", async () => {
  const source = quotaFixture([{ ...codex, value: { kind: "pending" } }, { ...deepseek, value: { kind: "pending" } }]);
  const screen = await renderPwa(<ProviderQuotaSection groupId={id(10)} subscribe={source.subscribe} active />);
  await expect.poll(() => items().map((row) => row.textContent)).toEqual(["Shared nameChecking quotas…", "DeepSeekChecking quotas…"]);
  source.item(deepseek);
  await expect.element(screen.getByText("3.25", { exact: true })).toBeVisible();
  expect(items()[0].textContent).toBe("Shared nameChecking quotas…");
  expect(items()[1].textContent).toBe("DeepSeekCNY0.00USD3.25");
  source.item(codex);
  await expect.element(screen.getByText("5 hours")).toBeVisible();
  await expect.element(screen.getByText("Checking quotas…")).not.toBeInTheDocument();
});

for (const emulateTouch of [false, true]) test(`first balance aligns at the right edge below refresh (${emulateTouch ? "touch" : "without enabling touch"})`, async ({ onTestFinished }) => {
  if (emulateTouch) {
    await enableTouch();
    onTestFinished(resetTouch);
    expect(matchMedia("(any-pointer: coarse)").matches).toBe(true);
  }
  const accountName = "Synthetic finance wallet with a very long account name";
  const source = quotaFixture([entry(21, accountName, { kind: "deepseek", balances: [{ currency: "CNY", balance: 58.2 }] }), codex]);
  const screen = await renderPwa(<div style={{ width: 222 }}><ProviderQuotaSection groupId={id(10)} subscribe={source.subscribe} active>
    <div data-last-detail>Account</div>
  </ProviderQuotaSection></div>);
  const account = screen.getByRole("button", { name: accountName, exact: true });
  await expect.element(account).toBeVisible();
  const refresh = screen.getByRole("button", { name: "Refresh quotas" });
  const button = refresh.element();
  const box = refreshBounds(button);
  const balance = screen.getByText("58.20 CNY", { exact: true }).element();
  const [first, next] = items().map(item => item.getBoundingClientRect());
  const title = screen.getByRole("heading", { name: "Quotas" }).element();
  const heading = title.getBoundingClientRect();
  const previous = document.querySelector("[data-last-detail]")!.getBoundingClientRect();
  const quota = button.closest(".pwa-provider-quota")!;
  const separatorTop = quota.getBoundingClientRect().top;
  const { borderTopWidth, marginTop, paddingTop, rowGap } = getComputedStyle(quota);
  const separatorWidth = parseFloat(borderTopWidth);
  expect(separatorWidth).toBeGreaterThan(0);
  expect(marginTop).toBe("12px");
  expect(paddingTop).toBe("12px");
  expect(rowGap).toBe(`${quotaRowGap}px`);
  expect(separatorTop - previous.bottom).toBe(12);
  const titleOffset = headingGridOffset(heading, box);
  expect(heading.top - separatorTop - separatorWidth).toBeCloseTo(12 + titleOffset, 1);
  expect(first.top - heading.bottom).toBeCloseTo(quotaRowGap + titleOffset, 1);
  const statusFontSize = matchMedia("(pointer: coarse)").matches ? "17px" : "14px";
  expect(getComputedStyle(title).fontSize).toBe(statusFontSize);
  expect(getComputedStyle(balance).fontSize).toBe(statusFontSize);
  const icon = button.querySelector("svg")!.getBoundingClientRect();
  expect(icon.width).toBe(14);
  expect(icon.right).toBe(first.right);
  expect(box.top).toBeGreaterThanOrEqual(previous.bottom);
  expect(box.bottom).toBeLessThanOrEqual(first.top);
  expect(balance.getBoundingClientRect().right).toBe(first.right);
  expect(document.elementFromPoint(first.right - 2, first.top + 1)?.closest("button")).toBeNull();
  expect(balance.scrollWidth).toBeLessThanOrEqual(balance.clientWidth);
  expect(first.height).toBeCloseTo(parseFloat(getComputedStyle(balance).lineHeight), 0);
  expect(next.top - first.bottom).toBe(quotaRowGap);
  expect(next.top).toBeGreaterThanOrEqual(box.bottom);
  const edgeY = box.height / 2;
  expect(document.elementFromPoint(box.left + refreshEdgeInset, box.top + edgeY)?.closest("button")).toBe(button);
  await account.click();
  await expect.element(screen.getByRole("tooltip")).toHaveTextContent(accountName);
  expect(source.refresh).not.toHaveBeenCalled();
  await refresh.click({ position: { x: refreshEdgeInset, y: edgeY } });
  expect(source.refresh).toHaveBeenCalledTimes(1);
});

test("desktop collapse releases filling without interrupting first results", async () => {
  const source = quotaFixture();
  const onFillingChange = vi.fn<(filling: boolean) => void>();
  const screen = await renderFoldableQuota(source, onFillingChange);
  const toggle = screen.getByRole("button", { name: "Toggle fold" });
  await expect.poll(() => source.subscribe.mock.calls.length).toBe(1);
  await toggle.click();
  expect(onFillingChange.mock.calls).toEqual([[true], [false]]);
  source.reset(codex.id);
  source.item(codex);
  await expect.poll(() => items().map((row) => row.textContent)).toEqual([expect.stringContaining("72.5% left")]);
  await toggle.click();
  expect(onFillingChange.mock.calls).toEqual([[true], [false]]);
  expect(source.subscribe).toHaveBeenCalledTimes(1);
});

test("reports filling until every first result, including a failed row, is available", async () => {
  const source = quotaFixture();
  const onFillingChange = vi.fn<(filling: boolean) => void>();
  const screen = await renderPwa(<ProviderQuotaSection groupId={id(10)} subscribe={source.subscribe} active onFillingChange={onFillingChange} />);
  await expect.poll(() => source.subscribe.mock.calls.length).toBe(1);
  expect(onFillingChange.mock.calls).toEqual([[true]]);

  source.reset(codex.id, deepseek.id);
  await expect.poll(() => items().map((row) => row.textContent)).toEqual(["Checking quotas…", "Checking quotas…"]);
  expect(onFillingChange.mock.calls).toEqual([[true]]);

  source.item({ ...codex, value: { kind: "pending" } });
  source.item(deepseek);
  await expect.poll(() => items().map((row) => row.textContent)).toEqual(["Shared nameChecking quotas…", "DeepSeekCNY0.00USD3.25"]);
  expect(onFillingChange.mock.calls).toEqual([[true]]);

  source.item({ ...codex, value: { kind: "failed", reason: "rate_limited" } });
  await expect.element(screen.getByText("Rate limited", { exact: true })).toBeVisible();
  expect(onFillingChange.mock.calls).toEqual([[true], [false]]);
});

for (const ending of ["empty reset", "disconnect", "unmount"] as const) {
  test(`clears filling on ${ending} before the first result`, async () => {
    const source = quotaFixture();
    const onFillingChange = vi.fn<(filling: boolean) => void>();
    const screen = await renderPwa(<ProviderQuotaSection groupId={id(10)} subscribe={source.subscribe} active onFillingChange={onFillingChange} />);
    await expect.poll(() => source.subscribe.mock.calls.length).toBe(1);
    expect(onFillingChange.mock.calls).toEqual([[true]]);

    if (ending === "empty reset") {
      source.reset();
      await expect.element(screen.getByRole("region", { name: "Provider quotas" })).not.toBeInTheDocument();
    } else if (ending === "disconnect") {
      source.disconnect();
      await expect.element(screen.getByRole("button", { name: "Refresh quotas" })).toBeDisabled();
      await expect.element(screen.getByRole("status")).toHaveTextContent("Connection failed");
    } else {
      await screen.unmount();
    }
    expect(onFillingChange.mock.calls).toEqual([[true], [false]]);
  });
}

test("refresh acceptance keeps display until each row completes, with unchanged values and single-row failure", async () => {
  const source = quotaFixture([deepseek, codex]);
  const onFillingChange = vi.fn<(filling: boolean) => void>();
  const accepted = Promise.withResolvers<void>();
  source.refresh.mockImplementationOnce(() => {
    source.item(deepseek, true);
    source.item(codex, true);
    return accepted.promise;
  });
  const screen = await renderPwa(<ProviderQuotaSection groupId={id(10)} subscribe={source.subscribe} active onFillingChange={onFillingChange} />);
  const button = screen.getByRole("button", { name: "Refresh quotas" });
  await expect.element(button).not.toBeDisabled();
  expect(onFillingChange).toHaveBeenLastCalledWith(false);
  onFillingChange.mockClear();
  await button.click();
  accepted.resolve();
  await expect.element(button).toBeDisabled();
  await expect.element(screen.getByText("3.25")).toBeVisible();
  await expect.element(screen.getByText("72.5%", { exact: false })).toBeVisible();
  (button.element() as HTMLButtonElement).click();
  expect(source.refresh).toHaveBeenCalledTimes(1);
  source.item(codex);
  await expect.element(button).toBeDisabled();
  source.item({ ...deepseek, value: { kind: "failed", reason: "rate_limited" } });
  await expect.element(screen.getByText("Rate limited", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("3.25")).toBeVisible();
  await expect.element(screen.getByText("72.5%", { exact: false })).toBeVisible();
  await expect.element(button).not.toBeDisabled();
  await expect.element(button).toHaveFocus();
  expect(onFillingChange).not.toHaveBeenCalled();
});

test("a low window and a same-batch query failure remain visible together when folded", async () => {
  const source = quotaFixture([imageOnly]);
  const screen = await renderFoldableQuota(source);
  await expect.poll(() => items().length).toBe(1);
  source.item({ ...imageOnly, value: { kind: "failed", reason: "rate_limited" } });
  await expect.poll(() => items()[0].textContent).toContain("Rate limited");
  expect(items()[0].textContent).toContain("Weekly5%");
  await screen.getByRole("button", { name: "Toggle fold" }).click();
  await expect.poll(alerts).toEqual(["Shared name · Rate limited", "Shared name · Weekly: 5% left"]);
  source.item(imageOnly);
  await expect.poll(alerts).toEqual(["Shared name · Weekly: 5% left"]);
  expect(source.subscribe).toHaveBeenCalledTimes(1);
});

test("keeps account and overall failures distinct while desktop actions are folded", async () => {
  const source = quotaFixture([{ ...deepseek, value: { kind: "failed", reason: "rate_limited" } }, codex]);
  const refresh = Promise.withResolvers<void>();
  source.refresh.mockImplementationOnce(() => refresh.promise);
  const screen = await renderFoldableQuota(source);
  const toggle = screen.getByRole("button", { name: "Toggle fold" });
  const refreshButton = screen.getByRole("button", { name: "Refresh quotas" });
  const retryButton = screen.getByRole("button", { name: "Retry quotas" });
  await refreshButton.click();
  await toggle.click();
  refresh.reject(new Error("private refresh details"));
  await expect.element(screen.getByText("Quota query failed", { exact: true })).toBeVisible();
  expect(alerts()).toEqual(["DeepSeek · Rate limited", "Quota query failed"]);
  await expect.element(refreshButton).toBeDisabled();
  (refreshButton.element() as HTMLButtonElement).click();
  expect(source.refresh).toHaveBeenCalledTimes(1);
  source.fail();
  await expect.poll(alerts).toEqual(["DeepSeek · Rate limited", "Quota query failed"]);
  await expect.element(retryButton).toBeDisabled();
  expect(retryButton.element().closest("[inert]")).not.toBeNull();
  (retryButton.element() as HTMLButtonElement).click();
  expect(document.body.textContent).not.toContain("private");
  expect(source.subscribe).toHaveBeenCalledTimes(1);
  await toggle.click();
  await expect.element(retryButton).not.toBeDisabled();
});

test("a rejected refresh stops loading; transport loss retains values until the next automatic reset", async () => {
  const source = quotaFixture([deepseek]);
  source.refresh.mockImplementationOnce(async () => {
    source.item(deepseek, true);
    throw new Error("private refresh details");
  });
  const screen = await renderPwa(<ProviderQuotaSection groupId={id(10)} subscribe={source.subscribe} active />);
  const button = screen.getByRole("button", { name: "Refresh quotas" });
  await expect.element(button).not.toBeDisabled();
  await button.click();
  await expect.element(screen.getByRole("status")).toHaveTextContent("Query failed");
  await expect.element(button).not.toBeDisabled();
  source.disconnect();
  await expect.element(screen.getByText("3.25")).toBeVisible();
  await expect.element(button).toBeDisabled();
  await expect.element(screen.getByRole("status")).toHaveTextContent("Connection failed");
  expect(source.subscribe).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).not.toContain("private");
  source.reset(codex.id);
  source.item(codex);
  await expect.element(screen.getByText("3.25")).not.toBeInTheDocument();
  await expect.element(button).not.toBeDisabled();
  await expect.element(screen.getByText("5 hours")).toBeVisible();
});

for (const mode of ["throw", "error", "closed"] as const) {
  test(`explicit retry reopens a ${mode} subscription without polling or accepting old events`, async () => {
    const attempts: ((update: Update) => void)[] = [];
    const close = vi.fn();
    const refresh = vi.fn(async () => {});
    const subscribe = vi.fn<ProviderQuotaSource["subscribe"]>((_group, update, error) => {
      attempts.push(update);
      if (attempts.length === 1 && mode === "throw") throw new Error("private subscribe failure");
      if (attempts.length === 1 && mode === "error") error(new Error("private subscribe failure"));
      else {
        update({ kind: "reset", ids: [deepseek.id] });
        update({ kind: "item", entry: deepseek, refreshing: false });
      }
      return { refresh, close };
    });
    const screen = await renderPwa(<ProviderQuotaSection groupId={id(10)} subscribe={subscribe} active />);
    await expect.poll(() => attempts.length).toBe(1);
    if (mode === "closed") attempts[0]({ kind: "closed" });
    const retry = screen.getByRole("button", { name: "Retry quotas" });
    await expect.element(retry).not.toBeDisabled();
    await expect.element(screen.getByRole("status")).toHaveTextContent("Query failed");
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(mode === "throw" ? 0 : 1);
    if (mode === "closed") {
      attempts[0]({ kind: "reset", ids: [] });
      await expect.element(screen.getByText("3.25")).toBeVisible();
    }
    await retry.click();
    await expect.element(screen.getByText("3.25")).toBeVisible();
    expect(subscribe).toHaveBeenCalledTimes(2);
    expect(refresh).not.toHaveBeenCalled();
    attempts[0]({ kind: "reset", ids: [] });
    attempts[0]({ kind: "item", entry: { ...deepseek, value: { kind: "failed", reason: "query_failed" } }, refreshing: false });
    await expect.element(screen.getByText("3.25")).toBeVisible();
    const button = screen.getByRole("button", { name: "Refresh quotas" });
    await expect.element(button).not.toBeDisabled();
    await button.click();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain("private");
  });
}

test("localizes fixed failure reasons and hides the entire section after an empty reset", async () => {
  setLanguagePreference("zh");
  const source = quotaFixture([{ ...deepseek, value: { kind: "failed", reason: "invalid_key" } }]);
  const screen = await renderPwa(<ProviderQuotaSection groupId={id(10)} subscribe={source.subscribe} active />);
  const section = screen.getByRole("region", { name: "供应商额度" });
  await expect.element(section.getByRole("heading", { name: "额度" })).toBeVisible();
  await expect.element(section.getByText("密钥无效", { exact: true })).toBeVisible();
  source.reset();
  await expect.element(section).not.toBeInTheDocument();
});
