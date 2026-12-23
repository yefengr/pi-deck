import { afterEach, expect, test } from "vitest";
import { page } from "vitest/browser";
import { cleanup } from "vitest-browser-react";
import { renderPwa } from "@/test/browser/render";
import { enableTouch, pointer, resetTouch } from "@/test/browser/swipe";
import { SessionStatusContent, type SessionStatusProps } from "./session-status";

const status: SessionStatusProps = {
  title: "Status spacing",
  providerModel: "Atlas",
  providerBinding: { groupId: "demo", groupName: "Development", stale: false },
  view: { kind: "ready", updatedAt: Date.UTC(2026, 11, 23), status: {
    thinking_level: "medium",
    context: { tokens: 156_000, window: 200_000, auto_compact: true, level: "high" },
    usage: { input: 20_000, output: 2_000, cache_read: 0, cache_write: 0, cache_hit_rate_session: null, cache_hit_rate_latest: null, cost: 0.12 },
    extensions: [{ key: "ci", label: "CI", text: "Checks passed" }],
    branch: "fix/session-timeout",
  } },
};
const rect = (element: Element) => element.getBoundingClientRect();
const transparent = "rgba(0, 0, 0, 0)";
const element = (selector: string) => document.querySelector<HTMLElement>(selector)!;

function renderContent(isDrawer: boolean) {
  return renderPwa(<div className={isDrawer ? "pwa-session-status-body" : undefined} style={{ width: isDrawer ? 320 : 222 }}><SessionStatusContent status={status} /></div>);
}

afterEach(async () => { await cleanup(); await resetTouch(); await page.viewport(1280, 900); });

for (const isDrawer of [false, true]) test(`groups share text alignment and compact spacing (${isDrawer ? "touch" : "fine pointer"})`, async () => {
  await page.viewport(isDrawer ? 390 : 1280, 900);
  if (isDrawer) await enableTouch();
  expect(matchMedia("(hover: hover) and (pointer: fine) and (not (any-pointer: coarse))").matches).toBe(!isDrawer);
  const screen = await renderContent(isDrawer);
  const context = screen.getByRole("button", { name: /^Context/ });
  const usage = screen.getByRole("button", { name: /^Usage/ });
  const model = screen.getByRole("button", { name: /^Model/ });
  for (const button of [context, usage, model]) expect(rect(button.element()).height).toBe(isDrawer ? 44 : 36);
  const heads = [context, usage, model].map(button => button.element().firstElementChild!);
  const contextDetail = element(".pwa-session-status-block .pwa-session-status-meta");
  const modelDetail = element(".pwa-session-status-block:last-of-type dt");
  for (const [head, detail] of [[heads[0], contextDetail], [heads[2], modelDetail]]) {
    expect(rect(detail).top - rect(head).bottom).toBeCloseTo(4, 0);
    expect(rect(detail).left).toBeCloseTo(rect(head).left, 0);
  }
  await usage.click();
  const usageDetail = element(".pwa-session-status-block:nth-child(2) dt");
  await expect.poll(() => rect(usageDetail).top - rect(heads[1]).bottom).toBeCloseTo(4, 0);
  await context.click();
  await usage.click();
  await model.click();
  await expect.poll(() => rect(usage.element()).top - rect(context.element()).bottom).toBe(0);
  await expect.poll(() => rect(model.element()).top - rect(usage.element()).bottom).toBe(0);
  const independent = element(".pwa-session-status-static");
  const branch = element(".pwa-session-status-branch-row");
  const time = element(".pwa-session-status-time");
  await expect.poll(() => rect(independent).top - rect(model.element()).bottom).toBe(8);
  expect(rect(branch).top - rect(independent).bottom).toBe(8);
  expect(rect(time).top - rect(branch).bottom).toBe(12);
  expect(rect(time).left).toBeCloseTo(rect(heads[0]).left, 0);
});

test("press feedback changes foreground only, keeps warning color, and releases after a scroll gesture", async () => {
  const screen = await renderContent(false);
  const button = screen.getByRole("button", { name: /^Context/ });
  const target = button.element();
  const warning = target.querySelector(".pwa-session-status-level")!;
  const originalColor = getComputedStyle(target).color;
  const warningColor = getComputedStyle(warning).color;
  await button.hover();
  expect(getComputedStyle(target).backgroundColor).toBe(transparent);
  const { x, y } = rect(target);
  pointer(target, "pointerdown", x + 10, y + 10);
  expect(target.hasAttribute("data-pwa-pressed")).toBe(false);
  await expect.poll(() => target.hasAttribute("data-pwa-pressed")).toBe(true);
  await expect.poll(() => getComputedStyle(target).color).not.toBe(originalColor);
  expect(getComputedStyle(target).backgroundColor).toBe(transparent);
  expect(getComputedStyle(warning).color).toBe(warningColor);
  pointer(window, "pointermove", x + 30, y + 10);
  expect(target.hasAttribute("data-pwa-pressed")).toBe(false);
  await expect.poll(() => getComputedStyle(target).color).toBe(originalColor);
  await expect.element(button).toHaveAttribute("aria-expanded", "true");
});
