import { afterEach, expect, test, vi } from "vitest";
import { cleanup } from "vitest-browser-react";
import type { ProviderQuota, ProviderQuotaEvent } from "@pi-deck/protocol/control";
import { renderPwa } from "@/test/browser/render";
import { setLanguagePreference } from "@/lib/i18n";
import { ProviderQuotaSection } from "./provider-quota-section";
import type { ProviderQuotaSource } from "./provider-quota";

const id = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const entry = (index: number, name: string, value: ProviderQuota["value"]): ProviderQuota => ({ id: id(index), name, value });
const resetAt = Date.UTC(2026, 11, 18, 10);
const codex = entry(1, "Shared name", { kind: "codex", plan: "Plus", windows: [{ windowSeconds: 18_000, remainingPercent: 72.5, resetAt }] });
const imageOnly = entry(2, "Shared name", { kind: "codex", windows: [{ windowSeconds: 604_800, remainingPercent: 5 }, { windowSeconds: 5_400, remainingPercent: 83 }] });
const deepseek = entry(3, "DeepSeek", { kind: "deepseek", balances: [{ currency: "CNY", balance: 0 }, { currency: "USD", balance: 3.25 }] });
const sub2api = entry(4, "Relay", { kind: "sub2api", plan: "Developer", currency: "USD", balance: 35.2, remaining: 10, limits: [{ period: "month", used: 64.8, total: 100 }] });
const unlimited = entry(5, "Other relay", { kind: "sub2api", plan: "Unlimited" });

type Update = ProviderQuotaEvent["update"];
function quotaFixture(initial: ProviderQuota[] = []) {
  let update: (event: Update) => void;
  let error: (error: unknown) => void;
  const item = (entry: ProviderQuota, refreshing = false) => update({ kind: "item", entry, refreshing });
  const refresh = vi.fn(async () => {});
  const subscribe = vi.fn<ProviderQuotaSource["subscribe"]>((_groupId, onUpdate, onError) => {
    update = onUpdate;
    error = onError;
    update({ kind: "reset", ids: initial.map(({ id }) => id) });
    initial.forEach((entry) => item(entry));
    return { close() {}, refresh };
  });
  return { subscribe, refresh, item, reset: (...ids: string[]) => update({ kind: "reset", ids }), disconnect: () => error(new Error("private details")) };
}
const items = () => Array.from(document.querySelectorAll(".pwa-provider-quota-item"));

afterEach(async () => { await cleanup(); setLanguagePreference("system"); });

test("shows separate account IDs, actual Codex windows, multiple currencies and plan-only responses", async () => {
  const { subscribe } = quotaFixture([codex, imageOnly, deepseek, sub2api, unlimited]);
  const screen = await renderPwa(<ProviderQuotaSection groupId={id(10)} subscribe={subscribe} active mobile />);
  await expect.poll(() => items().length).toBe(5);
  const [first, second, balances, plan, noAmounts] = items();
  expect(first.textContent).toContain("Shared name");
  expect(first.textContent).toContain("Codex subscription · Plus");
  expect(first.textContent).toContain("5 hours");
  expect(first.textContent).toContain("72.5%");
  expect(first.textContent).not.toContain("Weekly");
  expect(first.querySelector("time")?.dateTime).toBe(new Date(resetAt).toISOString());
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
  const box = screen.getByRole("button", { name: "Refresh quotas" }).element().getBoundingClientRect();
  expect(box.width).toBeGreaterThanOrEqual(44);
  expect(box.height).toBeGreaterThanOrEqual(44);
  expect(subscribe).toHaveBeenCalledExactlyOnceWith(id(10), expect.any(Function), expect.any(Function));
});

for (const language of ["en", "zh"] as const) {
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
    await renderPwa(<ProviderQuotaSection groupId={id(10)} subscribe={source.subscribe} active mobile={language === "zh"} />);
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
  const screen = await renderPwa(<ProviderQuotaSection groupId={id(10)} subscribe={source.subscribe} active mobile={false} />);
  await expect.poll(() => items().map((row) => row.textContent)).toEqual(["Shared nameChecking quotas…", "DeepSeekChecking quotas…"]);
  source.item(deepseek);
  await expect.element(screen.getByText("3.25", { exact: true })).toBeVisible();
  expect(items()[0].textContent).toBe("Shared nameChecking quotas…");
  expect(items()[1].textContent).toBe("DeepSeekCNY0.00USD3.25");
  source.item(codex);
  await expect.element(screen.getByText("5 hours")).toBeVisible();
  await expect.element(screen.getByText("Checking quotas…")).not.toBeInTheDocument();
});

test("refresh acceptance keeps display until each row completes, with unchanged values and single-row failure", async () => {
  const source = quotaFixture([deepseek, codex]);
  const accepted = Promise.withResolvers<void>();
  source.refresh.mockImplementationOnce(() => {
    source.item(deepseek, true);
    source.item(codex, true);
    return accepted.promise;
  });
  const screen = await renderPwa(<ProviderQuotaSection groupId={id(10)} subscribe={source.subscribe} active mobile={false} />);
  const button = screen.getByRole("button", { name: "Refresh quotas" });
  await expect.element(button).not.toBeDisabled();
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
  await expect.element(screen.getByText("Rate limited")).toBeVisible();
  await expect.element(screen.getByText("3.25")).not.toBeInTheDocument();
  await expect.element(screen.getByText("72.5%", { exact: false })).toBeVisible();
  await expect.element(button).not.toBeDisabled();
  await expect.element(button).toHaveFocus();
});

test("a rejected refresh stops loading, and a disconnect clears values until the next reset", async () => {
  const source = quotaFixture([deepseek]);
  source.refresh.mockImplementationOnce(async () => {
    source.item(deepseek, true);
    throw new Error("private refresh details");
  });
  const screen = await renderPwa(<ProviderQuotaSection groupId={id(10)} subscribe={source.subscribe} active mobile={false} />);
  const button = screen.getByRole("button", { name: "Refresh quotas" });
  await expect.element(button).not.toBeDisabled();
  await button.click();
  await expect.element(screen.getByRole("status")).toHaveTextContent("Query failed");
  await expect.element(button).not.toBeDisabled();
  source.disconnect();
  await expect.element(screen.getByText("3.25")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Retry quotas" })).not.toBeDisabled();
  expect(document.body.textContent).not.toContain("private");
  source.reset(codex.id);
  source.item(codex);
  await expect.element(button).not.toBeDisabled();
  await expect.element(screen.getByText("5 hours")).toBeVisible();
});

for (const mode of ["throw", "error", "closed"] as const) {
  test(`explicit retry reopens a ${mode} subscription without polling or accepting old events`, async () => {
    const attempts: ((update: Update) => void)[] = [];
    const refresh = vi.fn(async () => {});
    const subscribe = vi.fn<ProviderQuotaSource["subscribe"]>((_group, update, error) => {
      attempts.push(update);
      if (attempts.length === 1 && mode === "throw") throw new Error("private subscribe failure");
      if (attempts.length === 1 && mode === "error") error(new Error("private subscribe failure"));
      else {
        update({ kind: "reset", ids: [deepseek.id] });
        update({ kind: "item", entry: deepseek, refreshing: false });
      }
      return { refresh, close() {} };
    });
    const screen = await renderPwa(<ProviderQuotaSection groupId={id(10)} subscribe={subscribe} active mobile={false} />);
    await expect.poll(() => attempts.length).toBe(1);
    if (mode === "closed") attempts[0]({ kind: "closed" });
    const retry = screen.getByRole("button", { name: "Retry quotas" });
    await expect.element(retry).not.toBeDisabled();
    await expect.element(screen.getByRole("status")).toHaveTextContent("Query failed");
    expect(subscribe).toHaveBeenCalledTimes(1);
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
  const screen = await renderPwa(<ProviderQuotaSection groupId={id(10)} subscribe={source.subscribe} active mobile />);
  const section = screen.getByRole("region", { name: "供应商额度" });
  await expect.element(section).toBeVisible();
  await expect.element(screen.getByText("密钥无效")).toBeVisible();
  source.reset();
  await expect.element(section).not.toBeInTheDocument();
});
