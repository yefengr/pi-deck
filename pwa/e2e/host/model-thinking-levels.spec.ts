import { expect, type Page } from "playwright/test";
import { composer, desktopNavigation, inner, observeWire, pairPage, prepareContext, startLiveSession, startWorld, test } from "./fixture";

const REASONING_LEVELS = ["off", "minimal", "low", "medium", "high"];
const REASONING_MODEL = { provider: "fixture", id: "synthetic-thinking" };
const PLAIN_MODEL = { provider: "fixture", id: "synthetic-1" };
const target = (model: { provider: string; id: string }) => ({ provider: model.provider, model_id: model.id });

// 设置和列表互斥，内嵌面板接管高度动画，不能推动编辑框。
async function expectStablePickerTransition(page: Page) {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const clip = page.locator('.pwa-composer-inline-panel-clip');
  for (const expand of [true, false]) {
    const samples = await clip.evaluateHandle((node) => {
      const editor = document.querySelector('.pwa-composer-input')!;
      const frames: { list: boolean; dial: boolean; opacity: number; h: number; editor: number }[] = [];
      let capturing = true;
      const tick = () => {
        frames.push({ list: !!node.querySelector('.pwa-composer-model-options'), dial: !!node.querySelector('.pwa-composer-model-dial'),
          opacity: Number(getComputedStyle(node.querySelector('.pwa-composer-model-settings')!).opacity),
          h: node.getBoundingClientRect().height, editor: editor.getBoundingClientRect().top });
        if (capturing) requestAnimationFrame(tick);
      };
      tick();
      return () => { capturing = false; return frames; };
    });
    await clip.getByRole('button', { name: expand ? /^切换模型/ : /^返回$/ }).click();
    await expect(clip.locator('.pwa-composer-model-options')).toHaveCount(expand ? 1 : 0);
    await clip.evaluate(async (node) => {
      await Promise.allSettled(node.getAnimations({ subtree: true }).map(a => a.finished));
      await new Promise(requestAnimationFrame);
    });
    const frames = await samples.evaluate(stop => stop());
    await samples.dispose();
    const editorPositions = frames.map(f => f.editor);
    expect(Math.max(...editorPositions) - Math.min(...editorPositions)).toBeLessThanOrEqual(1);
    const heights = frames.map(f => f.h);
    expect(heights.some(h => h > Math.min(...heights) + 1 && h < Math.max(...heights) - 1)).toBe(true);
    expect(frames.every(f => f.list !== f.dial && f.opacity > 0)).toBe(true);
    expect(frames.some(f => f.opacity < 1)).toBe(true);
    expect(frames.at(-1)?.list).toBe(expand);
  }
}

test("真实 Host：切换模型后更新可选思考档位和实际生效值", async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
  try {
    await world.cli("project", "add", world.project);
    await world.host(); await world.online();
    await prepareContext(context, world);
    const page = await context.newPage();
    let holdPreview = false;
    let pendingReasoningChange: (() => void) | undefined;
    const pendingPreviews: (() => void)[] = [];
    const wire = await observeWire(page, world, {
      deliverLaunchPreview: deliver => { if (holdPreview) pendingPreviews.push(deliver); else deliver(); },
      deliverOutbound: (route, deliver) => {
        const request = inner(route);
        if (request?.type === "model_set" && request.model_id === REASONING_MODEL.id) pendingReasoningChange = deliver;
        else deliver();
      },
    });
    await pairPage(page, world, wire);
    await startLiveSession(page, wire);

    const chip = page.getByRole("button", { name: /^模型与思考设置/ });
    const thinking = page.getByRole("slider", { name: "思考级别", exact: true });
    const options = page.locator(".pwa-composer-effort-ticks span");
    const spinner = chip.locator(".pwa-operation-model-pending");
    const configurationToast = page.locator(".pwa-operation-notification").filter({ hasText: /模型已切换|思考级别已设置|正在更新模型与思考级别/ });
    const writes = (type: string) => wire.sent.map(inner).filter(frame => frame?.type === type);
    const replyTo = (id: unknown) => wire.received.map(inner).find(frame => frame?.in_reply_to === id);
    const confirmThinking = async (level: string, count: number) => {
      await expect.poll(() => writes("thinking_set").length).toBe(count);
      const request = writes("thinking_set").at(-1)!;
      expect(request).toMatchObject({ ...target(REASONING_MODEL), level });
      await expect.poll(() => replyTo(request.id)).toMatchObject({ type: "action_ok", action: "thinking_set", thinking_level: level });
      await expect(spinner).toHaveCount(0);
      await expect(configurationToast).toHaveCount(0);
    };
    const changeModel = async (id: string, label: RegExp) => {
      await page.getByRole("button", { name: /^切换模型/ }).click();
      await page.getByRole("button", { name: new RegExp(`\\b${id}\\b`) }).click();
      await expect(chip).toHaveAccessibleName(label);
    };

    await expect.poll(() => writes("list_models").length).toBe(1);
    const initial = writes("list_models")[0]!;
    await expect.poll(() => replyTo(initial.id)).toMatchObject({ type: "models_list", target_channel_id: initial.channel_id,
      current: PLAIN_MODEL, thinking_level: "off", available_thinking_levels: ["off"], truncated: false,
      models: expect.arrayContaining([
        expect.objectContaining({ ...PLAIN_MODEL, available_thinking_levels: ["off"] }),
        expect.objectContaining({ ...REASONING_MODEL, available_thinking_levels: REASONING_LEVELS }),
      ]),
    });
    await chip.click();
    await expect(page.getByRole('button', { name: /^切换模型/ })).toBeVisible();
    await expect(chip).toHaveAccessibleName(/思考级别 off$/);
    await expect(thinking).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByRole('button', { name: /^切换模型/ })).toBeHidden();
    await expect(chip).toBeFocused();

    await chip.click();
    await changeModel(REASONING_MODEL.id, /Synthetic reasoning.*思考级别 off$/);
    await expect.poll(() => pendingReasoningChange).toBeDefined();
    await expect(spinner).toBeVisible();
    await expect(thinking).toBeEnabled();
    await expect(options).toHaveText(["Off", "Minimal", "Low", "Medium", "High"]);
    await expect(thinking).toHaveAttribute('aria-valuetext', 'off');
    expect(writes("model_set")).toHaveLength(0);
    expect(writes("list_models")).toHaveLength(1);
    await thinking.click();
    await expect(chip).toHaveAccessibleName(/Synthetic reasoning.*思考级别 low$/);
    await expect(thinking).toBeFocused();
    expect(writes("thinking_set")).toHaveLength(0);
    pendingReasoningChange!();
    const reasoningWrite = writes("model_set")[0]!;
    await expect.poll(() => replyTo(reasoningWrite.id)).toMatchObject({ type: "action_ok", action: "model_set", model: REASONING_MODEL,
      thinking_level: "off", available_thinking_levels: REASONING_LEVELS });
    await confirmThinking("low", 1);
    await thinking.press('ArrowRight');
    await expect(chip).toHaveAccessibleName(/思考级别 medium$/);
    await expect(thinking).toBeFocused();
    await confirmThinking("medium", 2);

    await expectStablePickerTransition(page);
    const moves = () => writes("thinking_set").length;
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
    await confirmThinking("low", before + 1);

    await page.getByRole('button', { name: '设为项目默认', exact: true }).click();
    await expect(page.getByRole('button', { name: '已设为项目默认', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await changeModel(PLAIN_MODEL.id, /Synthetic 1.*思考级别 off$/);
    await expect.poll(() => writes("model_set").map(frame => ({ provider: frame?.provider, model_id: frame?.model_id })))
      .toEqual([target(REASONING_MODEL), target(PLAIN_MODEL)]);
    await expect.poll(() => replyTo(writes("model_set")[1]?.id)).toMatchObject({ type: "action_ok", action: "model_set", model: PLAIN_MODEL,
      thinking_level: "off", available_thinking_levels: ["off"] });
    await expect(spinner).toHaveCount(0);
    await expect(thinking).toHaveCount(0);
    await expect(page.getByRole('button', { name: '设为项目默认', exact: true })).toHaveAttribute('aria-pressed', 'false');
    await expect(configurationToast).toHaveCount(0);
    await page.keyboard.press('Escape');
    holdPreview = true;
    await desktopNavigation(page).getByTestId('chat-new').click();
    // 先读同一配对下的星标缓存，不能依赖控制通道先回包。
    await expect.poll(() => pendingPreviews.length).toBeGreaterThan(0);
    await expect(chip).toHaveAccessibleName(/Synthetic reasoning.*思考级别 low$/);
    holdPreview = false;
    for (const deliver of pendingPreviews) deliver();
    await expect(chip).toHaveAccessibleName(/Synthetic reasoning.*思考级别 low$/);
    expect(writes('start_slot')).toHaveLength(1);
    expect([...wire.sent, ...wire.received].map(inner).some(frame => frame && "model_thinking_levels" in frame)).toBe(false);
  } finally {
    await context.close();
    await world.cleanup();
  }
});

test("真实 Host：另一端改选后拒绝仍指向原模型的调档", async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
  try {
    await world.cli("project", "add", world.project);
    await world.host(); await world.online();
    await prepareContext(context, world);
    const page = await context.newPage();
    let held: { request: Record<string, unknown>; deliver: () => void } | undefined;
    const wire = await observeWire(page, world, {
      deliverOutbound: (route, deliver) => {
        const request = inner(route);
        if (request?.type === "thinking_set" && !held) held = { request, deliver };
        else deliver();
      },
    });
    await pairPage(page, world, wire);
    await startLiveSession(page, wire);
    const chip = page.getByRole("button", { name: /^模型与思考设置/ });
    await chip.click();
    await page.getByRole("button", { name: /^切换模型/ }).click();
    await page.getByRole("button", { name: /\bsynthetic-thinking\b/ }).click();
    const slider = page.getByRole("slider", { name: "思考级别", exact: true });
    const received = () => wire.received.map(inner);
    const sent = () => wire.sent.map(inner);
    await expect.poll(() => received().find(frame => frame?.type === "action_ok" && frame.action === "model_set"))
      .toMatchObject({ model: REASONING_MODEL, thinking_level: "off", available_thinking_levels: REASONING_LEVELS });
    await expect(chip.locator(".pwa-operation-model-pending")).toHaveCount(0);

    const peer = await context.newPage();
    const peerWire = await observeWire(peer, world);
    await peer.goto(`${world.baseURL}/app`);
    await expect(composer(peer)).toBeEnabled();
    const peerChip = peer.getByRole("button", { name: /^模型与思考设置/ });
    await expect(peerChip).toHaveAccessibleName(/Synthetic reasoning.*思考级别 off$/);
    await peerChip.click();
    await peer.getByRole("button", { name: /^切换模型/ }).click();
    const plainChoice = peer.getByRole("button", { name: /\bsynthetic-1\b/ });
    await expect(plainChoice).toBeVisible();

    await slider.press("End");
    await expect.poll(() => held?.request).toMatchObject({ ...target(REASONING_MODEL), level: "high" });
    await expect(chip).toHaveAccessibleName(/Synthetic reasoning.*思考级别 high$/);
    await plainChoice.click();
    await expect.poll(() => peerWire.received.map(inner).find(frame => frame?.type === "action_ok" && frame.action === "model_set"))
      .toMatchObject({ model: PLAIN_MODEL, thinking_level: "off" });
    const offset = wire.sent.length;
    held!.deliver();
    const rejected = held!.request;
    await expect.poll(() => received().find(frame => frame?.in_reply_to === rejected.id)).toMatchObject({
      type: "protocol_error", code: "invalid_message", target_channel_id: rejected.channel_id,
    });
    await expect.poll(() => {
      const readback = sent().slice(offset).find(frame => frame?.type === "list_models");
      return readback && received().find(frame => frame?.in_reply_to === readback.id);
    }).toMatchObject({ type: "models_list", current: PLAIN_MODEL, thinking_level: "off" });
    await expect(chip).toHaveAccessibleName(/Synthetic 1.*思考级别 off$/);
    await expect(chip.locator(".pwa-operation-model-pending")).toHaveCount(0);
    expect(sent().filter(frame => frame?.type === "thinking_set")).toEqual([rejected]);
    expect(sent().filter(frame => frame?.type === "model_set")).toHaveLength(1);
  } finally {
    await context.close();
    await world.cleanup();
  }
});

test('触控调档：三档字号的滑杆命中区均分并适应字宽，横滑不打开两侧抽屉', async ({ browser }) => {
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
    for (const [size, name, tick] of [['standard', 17, 14], ['large', 19, 15], ['xlarge', 21, 16]] as const) {
      await page.evaluate(s => { document.documentElement.dataset.pwaTextSize = s; }, size);
      await page.getByRole('button', { name: /^切换模型/ }).tap();
      await expect(slider).toHaveCount(0);
      await page.locator('.pwa-composer-model-options').getByRole('button', { name: '返回', exact: true }).tap();
      await expect(page.locator('.pwa-composer-level-title')).toHaveCount(0);
      await expect(page.locator('.pwa-composer-dial-model-name')).toHaveCSS('font-size', `${name}px`);
      await expect(page.locator('.pwa-composer-effort-ticks span').first()).toHaveCSS('font-size', `${tick}px`);
      // 平台字体不同，五个等宽触控格会为相邻标签间的 2px 留白适度加宽。
      const ticks = page.locator('.pwa-composer-effort-ticks > span');
      await expect(ticks).toHaveCount(5);
      await expect.poll(() => ticks.evaluateAll(items => {
        const labels = items.map(item => item.querySelector('b')!.getBoundingClientRect().width);
        const minCell = Math.ceil(Math.max(...labels.slice(1).map((w, i) => (w + labels[i]) / 2 + 2)));
        const cell = minCell <= 54 ? Math.max(50, minCell) : 50;
        const rail = items[0].parentElement!.parentElement!.querySelector('input')!.getBoundingClientRect();
        return items.every((item, i) => {
          const rect = item.getBoundingClientRect();
          return rect.width === cell && rect.left === rail.left + i * cell && rail.width === items.length * cell;
        });
      })).toBe(true);
      const box = (await slider.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44);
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
