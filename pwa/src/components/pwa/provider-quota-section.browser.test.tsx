import { afterEach, expect, test, vi } from "vitest";
import { cleanup } from "vitest-browser-react";
import type { ProviderQuota } from "@pi-deck/protocol/control";
import { renderPwa } from "@/test/browser/render";
import { setLanguagePreference } from "@/lib/i18n";
import { ProviderQuotaSection } from "./provider-quota-section";

const id = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const entry = (index: number, name: string, value: ProviderQuota["value"]): ProviderQuota => ({ id: id(index), name, value });
const resetAt = Date.UTC(2026, 11, 18, 10);
const codex = entry(1, "Shared name", { kind: "codex", windows: [{ period: "5h", remainingPercent: 72.5, resetAt }] });
const imageOnly = entry(2, "Shared name", { kind: "codex", windows: [{ period: "week", remainingPercent: 5 }] });
const deepseek = entry(3, "DeepSeek", { kind: "deepseek", balances: [{ currency: "CNY", balance: 0 }, { currency: "USD", balance: 3.25 }] });
const sub2api = entry(4, "Relay", { kind: "sub2api", plan: "Developer", currency: "USD", balance: 35.2, remaining: 10, limits: [{ period: "month", used: 64.8, total: 100 }] });
const unlimited = entry(5, "Other relay", { kind: "sub2api", plan: "Unlimited" });
const failed = entry(3, "DeepSeek", { kind: "failed" });

const items = () => Array.from(document.querySelectorAll(".pwa-provider-quota-item"));

afterEach(async () => { await cleanup(); setLanguagePreference("system"); });

test("shows separate account IDs, only returned periods, multiple currencies and plan-only responses", async () => {
  const read = vi.fn(async () => [codex, imageOnly, deepseek, sub2api, unlimited]);
  const screen = await renderPwa(<ProviderQuotaSection groupId={id(10)} read={read} active mobile />);
  await expect.poll(() => items().length).toBe(5);
  const [first, second, balances, plan, noAmounts] = items();
  expect(first.textContent).toContain("Shared name");
  expect(first.textContent).toContain("5 hours");
  expect(first.textContent).toContain("72.5%");
  expect(first.textContent).not.toContain("Weekly");
  expect(first.querySelector("time")?.dateTime).toBe(new Date(resetAt).toISOString());
  expect(second.textContent).toContain("Shared name");
  expect(second.textContent).toContain("Weekly5%");
  expect(second.querySelector("time")).toBeNull();
  expect(second.querySelector(".pwa-provider-quota-meter")?.hasAttribute("data-low")).toBe(true);
  expect(balances.textContent).toBe("DeepSeekCNY0USD3.25");
  expect(plan.textContent).toContain("35.2 USD");
  expect(plan.textContent).toContain("Developer");
  expect(plan.textContent).toContain("Available10 USD");
  expect(plan.textContent).toContain("Monthly · Used64.8 / 100 USD");
  expect(noAmounts.textContent).toBe("Other relayUnlimited");
  const box = screen.getByRole("button", { name: "Refresh quotas" }).element().getBoundingClientRect();
  expect(box.width).toBeGreaterThanOrEqual(44);
  expect(box.height).toBeGreaterThanOrEqual(44);
  expect(read.mock.calls).toEqual([[id(10), false]]);
});

test("refresh clears failed values, preserves other results and retries without exposing raw errors", async () => {
  const refresh = Promise.withResolvers<ProviderQuota[]>();
  const read = vi.fn<() => Promise<ProviderQuota[]>>()
    .mockResolvedValueOnce([deepseek, codex])
    .mockReturnValueOnce(refresh.promise)
    .mockRejectedValueOnce(new Error("private details"))
    .mockResolvedValueOnce([deepseek, codex]);
  const screen = await renderPwa(<ProviderQuotaSection groupId={id(10)} read={read} active mobile={false} />);
  await expect.element(screen.getByText("3.25")).toBeVisible();
  const button = screen.getByRole("button", { name: "Refresh quotas" });
  await button.click();
  await expect.element(screen.getByText("Checking quotas…")).toBeVisible();
  (button.element() as HTMLButtonElement).click();
  expect(read).toHaveBeenCalledTimes(2);
  refresh.resolve([failed, codex]);
  await expect.element(screen.getByText("Query failed")).toBeVisible();
  expect(screen.getByText("3.25").query()).toBeNull();
  await expect.element(screen.getByText("72.5%")).toBeVisible();
  await expect.element(button).toHaveFocus();
  await button.click();
  await expect.element(screen.getByRole("status")).toHaveTextContent("Query failed");
  expect(document.body.textContent).not.toContain("private details");
  expect(screen.getByText("72.5%").query()).toBeNull();
  await button.click();
  await expect.element(screen.getByText("3.25")).toBeVisible();
  expect(read.mock.calls).toEqual([[id(10), false], [id(10), true], [id(10), true], [id(10), true]]);
});

test("uses Chinese labels and hides the entire section if no templates are enabled", async () => {
  setLanguagePreference("zh");
  const read = vi.fn(async () => [failed]).mockResolvedValueOnce([failed]).mockResolvedValueOnce([]);
  const screen = await renderPwa(<ProviderQuotaSection groupId={id(10)} read={read} active mobile />);
  await expect.element(screen.getByRole("region", { name: "供应商额度" })).toBeVisible();
  await expect.element(screen.getByText("查询失败")).toBeVisible();
  await screen.getByRole("button", { name: "刷新额度" }).click();
  await expect.element(screen.getByRole("region", { name: "供应商额度" })).not.toBeInTheDocument();
  expect(read.mock.calls).toEqual([[id(10), false], [id(10), true]]);
});
