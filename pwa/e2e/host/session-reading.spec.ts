import { expect, test, type Page } from "playwright/test";
import { composer, desktopNavigation, firstMessageInput, inner, observeWire, pairPage, prepareContext, reply, selectSession, sessionRows, startLiveSession, startWorld } from "./fixture";

async function readingPosition(page: Page) {
  return page.locator(".pwa-message-list").evaluate(el => {
    const bounds = el.getBoundingClientRect();
    const bottom = Math.min(bounds.bottom, document.querySelector(".pwa-chat-footer")?.getBoundingClientRect().top ?? innerHeight, innerHeight);
    const top = Math.max(bounds.top, 0);
    const rows = [...el.querySelectorAll<HTMLElement>("[data-viewport-row]")];
    const row = rows.find(item => item.getBoundingClientRect().bottom > top)!;
    const height = bottom - top;
    return { screens: Math.max(0, rows.at(-1)!.getBoundingClientRect().bottom - bottom) / height, height,
      key: row.dataset.viewportRow!, offset: row.getBoundingClientRect().top - bounds.top };
  });
}

async function readAtDistance(page: Page, screens: number) {
  await page.locator(".pwa-message-list").evaluate((el, distance) => {
    const bounds = el.getBoundingClientRect();
    const bottom = Math.min(bounds.bottom, document.querySelector(".pwa-chat-footer")?.getBoundingClientRect().top ?? innerHeight, innerHeight);
    const height = bottom - Math.max(bounds.top, 0);
    const last = [...el.querySelectorAll("[data-viewport-row]")].at(-1)!;
    el.dispatchEvent(new WheelEvent("wheel", { deltaY: -height }));
    el.scrollTop = Math.ceil(el.scrollTop + last.getBoundingClientRect().bottom - bottom - distance * height);
  }, screens);
}

async function expectNoHistoryActions(page: Page) {
  await expect(page.locator(".pwa-message-list .pwa-earlier").locator("button, [role=button]")).toHaveCount(0);
  await expect(page.locator(".pwa-message-list").getByRole("button", {
    name: /^(加载更多|继续向下阅读|重试|重试加载更早的记录|重试加载后续记录)$/,
    includeHidden: true,
  })).toHaveCount(0);
}

for (const screens of [1.25, 2, 3]) test(`独立新建后切回按 ${screens} 屏总距离定位，原页后台返回、贴底状态与草稿独立保留`, async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1440, height: 840 }, reducedMotion: "no-preference" });
  try {
    await world.cli("project", "add", world.project);
    await world.host(); await world.online();
    await prepareContext(context, world);
    const page = await context.newPage();
    const wire = await observeWire(page, world);
    await pairPage(page, world, wire);
    const nav = desktopNavigation(page);
    const online = sessionRows(nav, "online");
    const list = page.locator(".pwa-message-list");
    const latest = page.locator(".pwa-latest-button");
    const text = (name: string) => Array.from({ length: 180 }, (_, i) => `${name} 第 ${i + 1} 行，核对两个会话的独立阅读位置。`).join("\n");
    await startLiveSession(page, wire, text("长文甲"));
    await composer(page).fill("甲的草稿");
    await readAtDistance(page, screens);
    await expect.poll(async () => Math.abs((await readingPosition(page)).screens - screens) * (await readingPosition(page)).height).toBeLessThanOrEqual(1);
    await expect(latest).toBeVisible();
    const original = await readingPosition(page);
    expect(original.offset).toBeLessThan(0);
    const visibility = (hidden: boolean) => page.evaluate(value => {
      // 无头 Chromium 切换标签时仍报告 visible，仅模拟应用收到的可见性事件。
      if (value) {
        Object.defineProperty(document, "hidden", { configurable: true, value: true });
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      } else {
        Reflect.deleteProperty(document, "hidden");
        Reflect.deleteProperty(document, "visibilityState");
      }
      document.dispatchEvent(new Event("visibilitychange"));
      return document.visibilityState;
    }, hidden);
    expect(await visibility(true)).toBe("hidden");
    expect(await visibility(false)).toBe("visible");
    await expect.poll(async () => Math.abs((await readingPosition(page)).offset - original.offset)).toBeLessThanOrEqual(1);
    await expect(composer(page)).toHaveValue("甲的草稿");
    await nav.getByTestId("chat-new").click();
    await expect(firstMessageInput(page)).toHaveValue("");
    await startLiveSession(page, wire, text("长文乙"));
    await composer(page).fill("乙的草稿");
    await expect(online).toHaveCount(2);
    for (const name of ["甲", "乙", "甲"]) {
      await selectSession(online.filter({ hasText: `长文${name}` }));
      await expect(composer(page)).toHaveValue(`${name}的草稿`);
      await expect(composer(page)).toBeEditable();
      await expect(list).toContainText(`长文${name} 第 180 行`);
      await expect(list).not.toContainText(name === "甲" ? "长文乙" : "长文甲");
      expect(await visibility(true)).toBe("hidden");
      expect(await visibility(false)).toBe("visible");
      await expect(composer(page)).toHaveValue(`${name}的草稿`);
      if (name === "甲" && screens <= 2) {
        await expect(latest).toBeVisible();
        await expect.poll(async () => (await readingPosition(page)).key).toBe(original.key);
        await expect.poll(async () => Math.abs((await readingPosition(page)).offset - original.offset)).toBeLessThanOrEqual(1);
      } else {
        await expect(latest).toHaveCount(0);
        await expect(reply(page)).toBeInViewport();
        await expect.poll(async () => (await readingPosition(page)).screens).toBeLessThanOrEqual(0.01);
      }
      await expectNoHistoryActions(page);
    }
    expect(world.inputs).toHaveLength(2);
  } finally {
    await context.close();
    await world.cleanup();
  }
});

for (const width of [390, 1440]) {
  test(`近处跨页面恢复只定位一次，主动移到远处后重连不抢位置 (${width}px)`, async ({ browser }) => {
    const world = await startWorld();
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width, height: 840 }, reducedMotion: "no-preference" });
    try {
      await world.cli("project", "add", world.project);
      await world.host(); await world.online();
      await prepareContext(context, world);
      const page = await context.newPage();
      const wire = await observeWire(page, world);
      await pairPage(page, world, wire);
      const prompt = Array.from({ length: 180 }, (_, i) => `阅读验收 ${i + 1}：逐行核对上传状态、重试提示与本地缓存。`).join("\n");
      await startLiveSession(page, wire, prompt);
      const list = page.locator(".pwa-message-list");
      await expect.poll(() => list.evaluate(el => el.scrollHeight / el.clientHeight)).toBeGreaterThan(3);
      // Working 退场允许暂借底部留白，跟随的落点以最后一行没有被输入区挡住为准。
      await expect.poll(() => list.evaluate(el => {
        const end = el.querySelector(".pwa-bottom-sentinel")!.getBoundingClientRect().top;
        return document.querySelector(".pwa-chat-footer")!.getBoundingClientRect().top - end;
      })).toBeGreaterThanOrEqual(0);
      await readAtDistance(page, 1.25);
      await expect.poll(async () => Math.abs((await readingPosition(page)).screens - 1.25)).toBeLessThanOrEqual(0.01);
      await expect(page.locator(".pwa-latest-button")).toBeVisible();
      const mark = await readingPosition(page);
      await page.goto("about:blank");
      await page.close();
      const reopened = await context.newPage();
      const next = await observeWire(reopened, world, { holdFirstSessionReady: true });
      await reopened.addInitScript(({ key, offset }) => {
        const samples: { ms: number; delta: number; alpha: number }[] = [];
        const state = { samples, mark: { key, offset } };
        Object.assign(window, { readingSamples: state });
        const tick = () => {
          const list = document.querySelector<HTMLElement>(".pwa-message-list");
          const row = list && [...list.querySelectorAll<HTMLElement>("[data-viewport-row]")].find(el => el.dataset.viewportRow === state.mark.key);
          if (list && row) samples.push({ ms: performance.now(), delta: row.getBoundingClientRect().top - list.getBoundingClientRect().top - state.mark.offset, alpha: Number(getComputedStyle(list).opacity) });
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }, mark);
      await reopened.goto(`${world.baseURL}/app`);
      expect(await reopened.evaluate(key => {
        const saved = JSON.parse(localStorage.getItem("pi-deck-session-positions") ?? "[]") as [string, {row?: string}][];
        return saved.some(([, value]) => value.row === key);
      }, mark.key)).toBe(true);
      const samples = () => reopened.evaluate(() => (window as unknown as { readingSamples: { samples: Array<{ ms: number; delta: number; alpha: number }> } }).readingSamples.samples);
      const syncs = () => next.sent.map(inner).filter(frame => frame?.type === "session_sync");
      await expect.poll(() => next.sent.map(inner).some(frame => frame?.type === "session_hello")).toBe(true);
      expect(syncs()).toHaveLength(0);
      await expect(reopened.locator(".pwa-composer-send")).toBeDisabled();
      // 尚不确定新末条时不先画旧位置，网络核验完成后第一帧就应落在原行。
      expect(await samples()).toEqual([]);
      next.releaseFirstSessionReady();
      await expect.poll(async () => (await samples()).length).toBeGreaterThan(2);
      await expect.poll(async () => (await samples()).at(-1)?.alpha).toBe(1);
      const initial = await samples();
      expect(initial.filter(sample => sample.alpha > 0).every(sample => Math.abs(sample.delta) <= 1), JSON.stringify(initial)).toBe(true);
      await readAtDistance(reopened, 3);
      await expect.poll(async () => (await readingPosition(reopened)).screens).toBeGreaterThan(2.9);
      const selected = await readingPosition(reopened);
      await reopened.evaluate(mark => {
        const state = (window as unknown as { readingSamples: { mark: { key: string; offset: number }; samples: unknown[] } }).readingSamples;
        state.mark = mark;
        state.samples.length = 0;
      }, selected);
      await expect(composer(reopened)).toBeEditable();
      await expect.poll(() => syncs().length).toBe(1);
      await composer(reopened).fill("重连保留草稿");
      next.disconnect();
      await expect.poll(() => syncs().length).toBe(2);
      await expect(composer(reopened)).toHaveValue("重连保留草稿");
      await expect.poll(async () => (await samples()).length).toBeGreaterThan(10);
      const frames = await samples();
      const jumps = frames.filter(sample => Math.abs(sample.delta) > 1);
      console.info({ width, firstPaintMs: initial[0].ms, syncLimits: syncs().map(frame => frame!.limit), jumps: jumps.length });
      expect(initial.some(sample => sample.alpha > 0 && sample.alpha < 1)).toBe(true);
      expect(frames.every(sample => sample.alpha === 1)).toBe(true);
      expect(jumps, JSON.stringify(frames)).toEqual([]);
      await expect.poll(async () => (await readingPosition(reopened)).key).toBe(selected.key);
      await expect.poll(async () => Math.abs((await readingPosition(reopened)).offset - selected.offset)).toBeLessThanOrEqual(1);
      await expectNoHistoryActions(reopened);
      expect(syncs().map(frame => frame!.limit)).toEqual([1, 1]);
      const beforeDown = syncs().length;
      await reopened.locator(".pwa-latest-button").click();
      await expect.poll(() => reopened.locator(".pwa-message-list").evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(1);
      expect(syncs()).toHaveLength(beforeDown);
      // 同一条真实通道接续发送；这次从跟随状态关闭，重开后不能再跳回旧的回看行。
      await reopened.locator(".pwa-composer-send").click();
      await expect(reply(reopened)).toHaveCount(2);
      await expect(reply(reopened).last()).toBeInViewport();
      await expect(composer(reopened)).toHaveValue("");
      await reopened.goto("about:blank");
      await reopened.close();
      const following = await context.newPage();
      await observeWire(following, world);
      await following.goto(`${world.baseURL}/app`);
      await expect(composer(following)).toBeEditable();
      await expect(reply(following)).toHaveCount(2);
      await expect.poll(() => following.locator(".pwa-message-list").evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(1);
      await expect(following.locator(".pwa-latest-button")).toHaveCount(0);
      expect(await following.evaluate(() => JSON.parse(localStorage.getItem("pi-deck-session-positions") ?? "[]").at(-1)?.[1]?.following)).toBe(true);
    } finally {
      await context.close();
      await world.cleanup();
    }
  });
}
