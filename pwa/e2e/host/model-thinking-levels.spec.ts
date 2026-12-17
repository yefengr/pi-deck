import { expect, test } from "playwright/test";
import { desktopNavigation, inner, observeWire, pairPage, prepareContext, startLiveSession, startWorld } from "./fixture";

test("真实 Host：切换模型后更新可选思考档位和实际生效值", async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
  try {
    await world.cli("project", "add", world.project);
    await world.host(); await world.online();
    await prepareContext(context, world);
    const page = await context.newPage();
    let holdPreview = false;
    const pendingPreviews: (() => void)[] = [];
    const wire = await observeWire(page, world, {
      deliverLaunchPreview: deliver => { if (holdPreview) pendingPreviews.push(deliver); else deliver(); },
    });
    await pairPage(page, world, wire);
    await startLiveSession(page, wire);

    const chip = page.getByRole("button", { name: /^模型与思考设置/ });
    const thinking = page.getByRole("slider", { name: "思考级别", exact: true });
    const options = page.locator(".pwa-composer-effort-ticks span");
    const changeModel = async (id: string, label: RegExp) => {
      await page.getByRole("button", { name: /^切换模型/ }).click();
      await page.getByRole("button", { name: new RegExp(`\\b${id}\\b`) }).click();
      await expect(chip).toHaveAccessibleName(label);
    };

    await expect.poll(() => wire.received.map(inner).some((frame) => frame?.type === "models_list" && Array.isArray(frame.available_thinking_levels))).toBe(true);
    await chip.click();
    await expect(page.getByRole('button', { name: /^切换模型/ })).toBeVisible();
    await expect(chip).toHaveAccessibleName(/思考级别 off$/);
    await expect(thinking).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByRole('button', { name: /^切换模型/ })).toBeHidden();
    await expect(chip).toBeFocused();

    await chip.click();
    await changeModel("synthetic-thinking", /Synthetic reasoning.*思考级别 off$/);
    await expect(options).toHaveText(["Off", "Minimal", "Low", "Medium", "High"]);
    await expect(thinking).toHaveAttribute('aria-valuetext', 'off');
    await thinking.click();
    await expect(chip).toHaveAccessibleName(/Synthetic reasoning.*思考级别 low$/);
    await expect(thinking).toBeFocused();
    await thinking.press('ArrowRight');
    await expect(chip).toHaveAccessibleName(/思考级别 medium$/);
    await expect(thinking).toBeFocused();

    // 连续检查真实布局；展开和收起只允许列表改变高度，不能把滑杆带走。
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const list = page.locator('.pwa-composer-model-options');
    for (const expand of [true, false]) {
      const samples = await list.evaluateHandle((node) => {
        const input = document.querySelector('.pwa-composer-model-effort input')!;
        const editor = document.querySelector('.pwa-composer-input')!;
        const frames: { y: number; h: number; editor: number }[] = [];
        let capturing = true;
        const tick = () => {
          frames.push({ y: input.getBoundingClientRect().top, h: node.getBoundingClientRect().height, editor: editor.getBoundingClientRect().top });
          if (capturing) requestAnimationFrame(tick);
        };
        tick();
        return () => { capturing = false; return frames; };
      });
      await page.getByRole('button', { name: expand ? /^切换模型/ : '收起模型列表' }).click();
      await expect.poll(() => list.evaluate((node) => node.getBoundingClientRect().height > 1)).toBe(expand);
      await list.evaluate(async (node) => {
        await Promise.allSettled(node.parentElement!.getAnimations({ subtree: true }).map(a => a.finished));
        await new Promise(requestAnimationFrame);
      });
      const frames = await samples.evaluate(stop => stop());
      await samples.dispose();
      const editorPositions = frames.map(f => f.editor);
      expect(Math.max(...editorPositions) - Math.min(...editorPositions)).toBeLessThanOrEqual(1);
      const heights = frames.map(f => f.h);
      expect(heights.some(h => h > 1 && h < Math.max(...heights) - 1)).toBe(true);
      const positions = frames.map(f => f.y);
      expect(Math.max(...positions) - Math.min(...positions)).toBeLessThanOrEqual(2);
    }
    const moves = () => wire.sent.map(inner).filter(f => f?.type === 'thinking_set').length;
    const before = moves();
    const bounds = (await thinking.boundingBox())!;
    const y = bounds.y + 15;
    await page.mouse.move(bounds.x + bounds.width * 0.7, y);
    await page.mouse.down();
    await page.mouse.move(bounds.x + bounds.width * 0.1, y, { steps: 10 });
    await page.mouse.move(bounds.x + bounds.width * 0.5, y, { steps: 6 });
    expect(moves()).toBe(before);
    await page.mouse.up();
    await expect(chip).toHaveAccessibleName(/思考级别 low$/);
    expect(moves()).toBe(before + 1);

    await page.getByRole('button', { name: '设为项目默认', exact: true }).click();
    await expect(page.getByRole('button', { name: '已设为项目默认', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await changeModel("synthetic-1", /思考级别 off$/);
    await expect(thinking).toHaveCount(0);
    await expect(page.getByRole('button', { name: '设为项目默认', exact: true })).toHaveAttribute('aria-pressed', 'false');
    expect(wire.sent.map(inner).filter((frame) => frame?.type === "model_set").map((frame) => frame?.model_thinking_levels)).toEqual([1, 1]);
    await page.keyboard.press('Escape');
    holdPreview = true;
    await desktopNavigation(page).getByTestId('chat-new').click();
    // 先读同一配对下的星标缓存，不能依赖控制通道先回包。
    await expect.poll(() => pendingPreviews.length).toBeGreaterThan(0);
    await expect(chip).toHaveAccessibleName(/Synthetic reasoning.*思考级别 low$/);
    holdPreview = false;
    for (const deliver of pendingPreviews) deliver();
    await expect(chip).toHaveAccessibleName(/Synthetic reasoning.*思考级别 low$/);
    expect(wire.sent.map(inner).filter(f => f?.type === 'start_slot')).toHaveLength(1);
  } finally {
    await context.close();
    await world.cleanup();
  }
});

test('触控调档：三档字号的滑杆命中区一致，横滑不打开两侧抽屉', async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, serviceWorkers: 'block' });
  try {
    await world.cli('project', 'add', world.project);
    await world.host(); await world.online();
    await prepareContext(context, world);
    const page = await context.newPage();
    const wire = await observeWire(page, world);
    await pairPage(page, world, wire);
    const chip = page.getByRole('button', { name: /^模型与思考设置/ });
    await expect(chip).toHaveAccessibleName(/思考级别 off$/);
    await chip.tap();
    await page.getByRole('button', { name: /^切换模型/ }).tap();
    await page.getByRole('button', { name: /synthetic-thinking/ }).tap();
    const slider = page.getByRole('slider', { name: '思考级别' });
    await expect(slider).toHaveAttribute('aria-valuetext', 'off');
    const client = await context.newCDPSession(page);
    for (const [size, title, name, tick] of [['standard', 18, 17, 14], ['large', 20, 19, 15], ['xlarge', 22, 21, 16]] as const) {
      await page.evaluate(s => { document.documentElement.dataset.pwaTextSize = s; }, size);
      await page.getByRole('button', { name: /^切换模型/ }).tap();
      await expect(page.getByRole('button', { name: '收起模型列表' })).toBeVisible();
      await expect(page.locator('.pwa-composer-level-title')).toHaveCSS('font-size', `${title}px`);
      await expect(page.locator('.pwa-composer-dial-model-name')).toHaveCSS('font-size', `${name}px`);
      await expect(page.locator('.pwa-composer-effort-ticks span').first()).toHaveCSS('font-size', `${tick}px`);
      await expect(slider).toHaveCSS('height', '54px');
      await page.getByRole('button', { name: '收起模型列表' }).tap();
      const box = (await slider.boundingBox())!;
      const point = (step: number) => ({ x: box.x + (step + 0.5) * box.width / 5, y: box.y + 36 });
      await page.touchscreen.tap(point(0).x, point(0).y);
      await expect(slider).toHaveAttribute('aria-valuetext', 'off');
      for (const step of [0, 1, 2, 3, 4]) await client.send('Input.dispatchTouchEvent', {
        type: step ? 'touchMove' : 'touchStart', touchPoints: [point(step)],
      });
      await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await expect(chip).toHaveAccessibleName(/思考级别 high$/);
      await expect(slider).toHaveAttribute('aria-valuetext', 'high');
      await expect(page.getByRole('dialog')).toHaveCount(0);
    }
    expect(wire.sent.map(inner).some(f => f?.type === 'start_slot' || f?.type === 'thinking_set')).toBe(false);
  } finally {
    await context.close();
    await world.cleanup();
  }
});
