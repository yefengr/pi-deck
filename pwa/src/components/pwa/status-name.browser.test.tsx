import { afterEach, expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { cleanup } from "vitest-browser-react";
import { renderPwa } from "@/test/browser/render";
import { enableTouch, resetTouch, touchOrigin, touchTap } from "@/test/browser/swipe";
import { StatusName } from "./status-name";

const model = "A very long synthetic provider name for exploratory session previews";
const branch = "feat/demo-workspace-with-a-long-branch-ending-in-confirmation";

afterEach(async () => {
  window.getSelection()?.removeAllRanges();
  await cleanup();
  await resetTouch();
  await page.viewport(1280, 900);
});

test("only a measured overflow is interactive and the hover layer stays selectable", async () => {
  const screen = await renderPwa(<div data-name-stage style={{ width: 120, marginBlockStart: 100 }}>
    <StatusName value="Atlas" /><StatusName value={model} />
  </div>);
  const short = screen.getByText("Atlas", { exact: true });
  expect(short.element().hasAttribute("tabindex")).toBe(false);
  await short.hover();
  expect(screen.getByRole("tooltip").query()).toBeNull();
  const name = screen.getByRole("button", { name: model });
  await expect.element(name).toBeVisible();
  expect(getComputedStyle(name.element()).textOverflow).toBe("ellipsis");
  expect(name.element().textContent).toBe(model);
  expect(name.element().scrollWidth).toBeGreaterThan(name.element().clientWidth);
  await name.hover();
  const layer = page.getByRole("tooltip");
  await expect.element(layer).toHaveTextContent(model);
  await layer.hover();
  expect(getComputedStyle(layer.element()).userSelect).toBe("text");
  window.getSelection()?.selectAllChildren(layer.element());
  expect(window.getSelection()?.toString()).toBe(model);
  window.getSelection()?.removeAllRanges();
  document.querySelector<HTMLElement>("[data-name-stage]")!.style.width = "800px";
  await expect.element(layer).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: model }).query()).toBeNull();
});

test("Git retains visible ends, while touch and keyboard can read and dismiss the full value", async () => {
  await page.viewport(390, 700);
  await enableTouch();
  const screen = await renderPwa(<div style={{ width: 150, marginBlockStart: 100 }}>
    <StatusName value={branch} middle />
  </div>);
  const name = screen.getByRole("button", { name: branch });
  await expect.element(name).toBeVisible();
  expect(name.element().textContent).toMatch(/^feat\/.*….*ation$/u);
  expect(name.element().scrollWidth).toBeLessThanOrEqual(name.element().clientWidth);
  await userEvent.keyboard("{Tab}");
  await expect.element(name).toHaveFocus();
  const layer = page.getByRole("tooltip");
  await expect.element(layer).toHaveTextContent(branch);
  expect(getComputedStyle(layer.element()).fontFamily).toBe(getComputedStyle(name.element()).fontFamily);
  await userEvent.keyboard("{Escape}");
  await expect.element(layer).not.toBeInTheDocument();
  await expect.element(name).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(layer).toHaveTextContent(branch);
  await userEvent.keyboard("{Escape}");
  await touchTap(touchOrigin(name.element()));
  await expect.element(layer).toHaveTextContent(branch);
  const bounds = layer.element().getBoundingClientRect();
  expect(bounds.left).toBeGreaterThanOrEqual(0);
  expect(bounds.right).toBeLessThanOrEqual(window.innerWidth);
});
