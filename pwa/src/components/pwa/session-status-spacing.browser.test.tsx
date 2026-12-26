import { afterEach, expect, test } from "vitest";
import { cdp, page } from "vitest/browser";
import { cleanup, render } from "vitest-browser-react";
import type { CSSProperties } from "react";
import { renderPwa } from "@/test/browser/render";
import { PwaUiProvider } from "./pwa-ui-provider";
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

afterEach(async () => {
  await cleanup();
  await resetTouch();
  await cdp().send("Emulation.setEmulatedMedia", { features: [] });
  delete document.documentElement.dataset.pwaTextSize;
  await page.viewport(1280, 900);
});

for (const isDrawer of [false, true]) test(`groups share text alignment and compact spacing (${isDrawer ? "touch" : "fine pointer"})`, async () => {
  await page.viewport(isDrawer ? 390 : 1280, 900);
  if (isDrawer) await enableTouch();
  expect(matchMedia("(hover: hover) and (pointer: fine) and (not (any-pointer: coarse))").matches).toBe(!isDrawer);
  const screen = await renderContent(isDrawer);
  const context = screen.getByRole("button", { name: /^Context/ });
  const usage = screen.getByRole("button", { name: /^Usage/ });
  const model = screen.getByRole("button", { name: /^Model/ });
  const buttons = [context, usage, model].map(button => button.element());
  const heads = buttons.map(button => button.firstElementChild!);
  for (const button of buttons) expect(rect(button).height).toBe(isDrawer ? 44 : 32);
  const top = rect(element(isDrawer ? ".pwa-session-status-body" : ".pwa-session-status-content")).top;
  expect(rect(buttons[0]).top).toBe(top);
  if (!isDrawer) expect(Math.round(rect(heads[0]).top - top)).toBe(12);
  const contextDetail = element(".pwa-session-status-block .pwa-session-status-meta");
  const modelDetail = element(".pwa-session-status-block:last-of-type dt");
  for (const [head, detail] of [[heads[0], contextDetail], [heads[2], modelDetail]]) {
    expect(rect(detail).top - rect(head).bottom).toBeCloseTo(4, 0);
    expect(rect(detail).left).toBeCloseTo(rect(head).left, 0);
  }
  if (!isDrawer) {
    expect(Math.round(rect(heads[1]).top - rect(contextDetail).bottom)).toBe(12);
    expect(Math.round(rect(heads[2]).top - rect(heads[1]).bottom)).toBe(25);
  }
  await usage.click();
  const usageDetail = element(".pwa-session-status-block:nth-child(2) dt");
  await expect.poll(() => rect(usageDetail).top - rect(heads[1]).bottom).toBeCloseTo(4, 0);
  await context.click();
  await usage.click();
  await model.click();
  await expect.poll(() => element(".pwa-session-status-content").getAnimations({ subtree: true }).filter(animation => animation instanceof CSSTransition).length).toBe(0);
  await expect.poll(() => rect(usage.element()).top - rect(context.element()).bottom).toBe(0);
  await expect.poll(() => rect(model.element()).top - rect(usage.element()).bottom).toBeCloseTo(12 + parseFloat(getComputedStyle(element('[data-status-group="model"]')).borderTopWidth), 0);
  const independent = element(".pwa-session-status-static");
  const branch = element(".pwa-session-status-branch-row");
  const time = element(".pwa-session-status-time");
  const environment = element(".pwa-session-status-environment");
  const line = parseFloat(getComputedStyle(environment).borderTopWidth);
  await expect.poll(() => rect(independent).top - rect(model.element()).bottom).toBeCloseTo(24 + line, 0);
  expect(line).toBeGreaterThan(0);
  expect(rect(environment).top - rect(model.element()).bottom).toBe(12);
  const footer = element(".pwa-session-status-footer");
  expect(parseFloat(getComputedStyle(footer).borderTopWidth)).toBe(0);
  expect(rect(footer).top - rect(independent).bottom).toBe(4);
  expect(rect(branch).top - rect(footer).top).toBe(0);
  expect(rect(time).top - rect(branch).bottom).toBe(4);
  expect(rect(time).left).toBeCloseTo(rect(heads[0]).left, 0);
});

test("the divider belongs to the environment group, even with only time or branch, never to an empty region", async () => {
  if (status.view.kind !== "ready") throw new Error("Expected ready fixture");
  const live = { ...status.view.status, branch: null, extensions: [] };
  const fixture = (props: SessionStatusProps) => <PwaUiProvider><div className="pwa-root">
    <SessionStatusContent status={props} />
  </div></PwaUiProvider>;
  const confirmed = (updatedAt: number) => fixture({ ...status, view: { kind: "ready", status: live, updatedAt } });
  const preview = (model?: string, branch?: string) => fixture({ title: "Demo", view: { kind: "loading" }, preview: { model, branch } });
  const screen = await render(confirmed(0));
  const footer = () => element(".pwa-session-status-footer");
  const environment = () => element(".pwa-session-status-environment");
  const border = () => parseFloat(getComputedStyle(environment()).borderTopWidth);
  expect(border()).toBeGreaterThan(0);
  expect(rect(footer()).top - rect(environment()).top - border()).toBe(12);
  await screen.rerender(preview("Atlas", "main"));
  expect(border()).toBeGreaterThan(0);
  expect(footer().querySelector("time")).toBeNull();
  await screen.rerender(preview(undefined, "main"));
  expect(border()).toBe(0);
  await screen.rerender(confirmed(Number.NaN));
  expect(footer()).toBeNull();
  await screen.rerender(preview("Atlas"));
  expect(footer()).toBeNull();
});

for (const touch of [false, true]) test(`card and drawer share all three text tiers (${touch ? "touch" : "desktop"})`, async () => {
  if (touch) await enableTouch();
  await renderPwa(<>
    <div data-status-card style={{ width: 222 }}><SessionStatusContent status={status} /></div>
    <div className="pwa-session-status-body" style={{ width: 320 }}><SessionStatusContent status={status} /></div>
  </>);
  for (const [tier, index] of [["standard", 0], ["large", 1], ["xlarge", 2]] as const) {
    document.documentElement.dataset.pwaTextSize = tier;
    const sizes = touch ? [17 + index * 2, 14 + index] : [14 + index * 2, 13 + index];
    for (const surface of ["[data-status-card]", ".pwa-session-status-body"]) {
      expect(getComputedStyle(element(`${surface} .pwa-status-toggle`)).fontSize).toBe(`${sizes[0]}px`);
      expect(getComputedStyle(element(`${surface} .pwa-session-status-meta`)).fontSize).toBe(`${sizes[1]}px`);
    }
  }
});

test("quota boundary belongs to the model fold and its empty track uses edge", async () => {
  const screen = await renderPwa(<SessionStatusContent status={status} quota={{
    rows: [{ id: "quota", entry: { id: "quota", name: "Codex", value: { kind: "codex", windows: [{ windowSeconds: 18_000, remainingPercent: 50 }] } } }],
    initial: false, filling: false, pending: false, active: true, error: undefined, refresh() {},
  }} />);
  const quota = element(".pwa-provider-quota");
  const border = parseFloat(getComputedStyle(quota).borderTopWidth);
  const head = element(".pwa-provider-quota-head");
  expect(border).toBeGreaterThan(0);
  expect(getComputedStyle(quota).marginTop).toBe("12px");
  expect(rect(head).top - rect(quota).top - border).toBe(12);
  const track = element(".pwa-provider-quota-meter");
  const probe = document.createElement("span");
  probe.style.backgroundColor = "var(--pwa-edge)";
  track.append(probe);
  expect(getComputedStyle(track).backgroundColor).toBe(getComputedStyle(probe).backgroundColor);
  await screen.getByRole("button", { name: /^Model/ }).click();
  await expect.poll(() => rect(quota.closest(".pwa-collapse")!).height).toBe(0);
  expect(quota.closest(".pwa-collapse")!.hasAttribute("inert")).toBe(true);
});

test("only section labels emphasize normal status data, including after model hover", async () => {
  const screen = await renderContent(false);
  await screen.getByRole("button", { name: /^Usage/ }).click();
  await screen.getByRole("button", { name: /^Model/ }).hover();
  const normal = getComputedStyle(element(".pwa-session-status-meta"));
  const ink = getComputedStyle(element(".pwa-root")).color;
  expect(normal.color).not.toBe(ink);
  const labels = document.querySelectorAll(".pwa-status-toggle-label");
  expect(labels).toHaveLength(3);
  for (const label of labels) {
    expect(getComputedStyle(label).color).toBe(ink);
    expect(getComputedStyle(label).fontWeight).toBe("600");
  }
  const selectors = [".pwa-session-status-percent", ".pwa-status-toggle .pwa-status-summary", ".pwa-status-model",
    ".pwa-session-status-row dt", ".pwa-session-status-row dd", ".pwa-session-status-branch-row .pwa-status-name", ".pwa-session-status-time"];
  for (const selector of selectors) {
    const nodes = document.querySelectorAll(selector);
    expect(nodes.length, selector).toBeGreaterThan(0);
    for (const node of nodes) {
      const style = getComputedStyle(node);
      expect(style.color, selector).toBe(normal.color);
      expect(style.fontWeight, selector).toBe("400");
      expect(style.fontFamily, selector).toBe(normal.fontFamily);
    }
  }
  expect(getComputedStyle(element(".pwa-session-status-level")).color).not.toBe(normal.color);
});

for (const reduced of [false, true]) test(`handoff reveals actual content ${reduced ? "without" : "with"} layout motion`, async () => {
  await cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: reduced ? "reduce" : "no-preference" }] });
  const preview: SessionStatusProps = { title: status.title, view: { kind: "loading" }, preview: { model: "Atlas", thinking: "medium" } };
  const fixture = (session: SessionStatusProps) => <PwaUiProvider><div className="pwa-root" style={{ width: 222, "--pwa-duration-collapse-in": "1s" } as CSSProperties}>
    <SessionStatusContent status={session} />
  </div></PwaUiProvider>;
  const screen = await render(fixture(preview));
  const heading = () => element(".pwa-status-heading[data-model]");
  const before = heading();
  const top = rect(before).top;
  expect(document.querySelector("time")).toBeNull();
  await screen.rerender(fixture(status));
  expect(heading()).toBe(before);
  const arrivals = [...document.querySelectorAll<HTMLElement>("[data-status-arriving]")];
  expect(arrivals).toHaveLength(3);
  const motion = arrivals.flatMap(node => node.getAnimations()).filter((animation): animation is CSSTransition => animation instanceof CSSTransition);
  const grid = motion.filter(animation => animation.transitionProperty === "grid-template-rows");
  expect(motion.filter(animation => animation.transitionProperty === "opacity")).toHaveLength(3);
  if (reduced) {
    expect(grid).toHaveLength(0);
    expect(rect(before).top).toBeGreaterThan(top);
  } else {
    expect(grid).toHaveLength(3);
    grid.forEach(animation => { animation.pause(); animation.currentTime = 500; });
    const midway = rect(before).top;
    grid.forEach(animation => animation.finish());
    expect(midway).toBeGreaterThan(top);
    expect(midway).toBeLessThan(rect(before).top);
  }
  expect(document.querySelector("time")?.dateTime).toBe(new Date(Date.UTC(2026, 11, 23)).toISOString());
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
