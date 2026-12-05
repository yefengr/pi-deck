import { expect, test } from "playwright/test";
import { inner, observeWire, pairPage, prepareContext, startLiveSession, startWorld } from "./fixture";

test("真实 Host：切换模型后更新可选思考档位和实际生效值", async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
  try {
    await world.cli("project", "add", world.project);
    await world.host(); await world.online();
    await prepareContext(context, world);
    const page = await context.newPage();
    const wire = await observeWire(page, world);
    await pairPage(page, world, wire);
    await startLiveSession(page, wire);

    const chip = page.getByRole("button", { name: /^模型与思考设置/ });
    const thinking = page.getByRole("group", { name: "思考级别", exact: true });
    const options = thinking.locator(".pwa-command-choice");
    const openThinking = async () => {
      await chip.click();
      await page.getByRole("menuitem", { name: /^思考级别/ }).click();
    };
    const changeModel = async (id: string, label: RegExp) => {
      await chip.click();
      await page.getByRole("menuitem", { name: /^切换模型/ }).click();
      await page.getByRole("menuitem", { name: new RegExp(`\\b${id}\\b`) }).click();
      await expect(chip).toHaveAccessibleName(label);
    };

    await expect.poll(() => wire.received.map(inner).some((frame) => frame?.type === "models_list" && Array.isArray(frame.available_thinking_levels))).toBe(true);
    await openThinking();
    await expect(options).toHaveText(["off"]);
    await expect(options.first()).toHaveAttribute("data-selected", "true");
    await page.keyboard.press("Escape");
    await expect(thinking).toBeHidden();
    await expect(chip).toBeFocused();

    await changeModel("synthetic-thinking", /Synthetic reasoning/);
    await openThinking();
    await expect(options).toHaveText(["off", "minimal", "low", "medium", "high"]);
    await thinking.getByRole("menuitem", { name: "low", exact: true }).click();
    await expect(chip).toHaveAccessibleName(/Synthetic reasoning.*思考级别 low$/);

    await changeModel("synthetic-1", /思考级别 off$/);
    await openThinking();
    await expect(options).toHaveText(["off"]);
    await expect(options.first()).toHaveAttribute("data-selected", "true");
    expect(wire.sent.map(inner).filter((frame) => frame?.type === "model_set").map((frame) => frame?.model_thinking_levels)).toEqual([1, 1]);
  } finally {
    await context.close();
    await world.cleanup();
  }
});
