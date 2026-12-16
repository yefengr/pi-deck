import { expect, test } from "playwright/test";
import { composer, desktopNavigation, firstMessageInput, inner, observeWire, pairPage, prepareContext, reply, selectSession, sessionRows, startLiveSession, startWorld } from "./fixture";

test("独立新建后切回，两个在线会话分别恢复回看位置、贴底状态和草稿", async ({ browser }) => {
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
    const text = (name: string) => Array.from({ length: 100 }, (_, i) => `${name} 第 ${i + 1} 行，核对两个会话的独立阅读位置。`).join("\n");
    await startLiveSession(page, wire, text("长文甲"));
    await composer(page).fill("甲的草稿");
    await list.evaluate(el => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -500 }));
      el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) / 3);
    });
    await expect(latest).toBeVisible();
    const offset = () => list.evaluate(el => el.querySelector("[data-viewport-row]")!.getBoundingClientRect().top - el.getBoundingClientRect().top);
    const original = await offset();
    expect(original).toBeLessThan(0);
    await nav.getByTestId("chat-new").click();
    await expect(firstMessageInput(page)).toHaveValue("");
    await startLiveSession(page, wire, text("长文乙"));
    await composer(page).fill("乙的草稿");
    await expect(online).toHaveCount(2);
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
    for (const name of ["甲", "乙", "甲"]) {
      await selectSession(online.filter({ hasText: `长文${name}` }));
      await expect(composer(page)).toHaveValue(`${name}的草稿`);
      await expect(composer(page)).toBeEditable();
      await expect(list).toContainText(`长文${name} 第 100 行`);
      await expect(list).not.toContainText(name === "甲" ? "长文乙" : "长文甲");
      expect(await visibility(true)).toBe("hidden");
      expect(await visibility(false)).toBe("visible");
      await expect(composer(page)).toHaveValue(`${name}的草稿`);
      if (name === "甲") {
        await expect(latest).toBeVisible();
        await expect.poll(async () => Math.abs((await offset()) - original)).toBeLessThanOrEqual(1);
      } else {
        await expect(latest).toHaveCount(0);
        await expect(reply(page)).toBeInViewport();
      }
    }
    expect(world.inputs).toHaveLength(2);
  } finally {
    await context.close();
    await world.cleanup();
  }
});

for (const width of [390, 1440]) {
  test(`回看跨页面恢复，握手前预览与重连不重播或抢位置 (${width}px)`, async ({ browser }) => {
    const world = await startWorld();
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width, height: 840 }, reducedMotion: "no-preference" });
    try {
      await world.cli("project", "add", world.project);
      await world.host(); await world.online();
      await prepareContext(context, world);
      const page = await context.newPage();
      const wire = await observeWire(page, world);
      await pairPage(page, world, wire);
      const prompt = Array.from({ length: 110 }, (_, i) => `阅读验收 ${i + 1}：逐行核对上传状态、重试提示与本地缓存。`).join("\n");
      await startLiveSession(page, wire, prompt);
      const list = page.locator(".pwa-message-list");
      await expect.poll(() => list.evaluate(el => el.scrollHeight / el.clientHeight)).toBeGreaterThan(3);
      // Working 退场允许暂借底部留白，跟随的落点以最后一行没有被输入区挡住为准。
      await expect.poll(() => list.evaluate(el => {
        const end = el.querySelector(".pwa-bottom-sentinel")!.getBoundingClientRect().top;
        return document.querySelector(".pwa-chat-footer")!.getBoundingClientRect().top - end;
      })).toBeGreaterThanOrEqual(0);
      await list.evaluate(el => {
        el.dispatchEvent(new WheelEvent("wheel", { deltaY: -500 }));
        el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) / 3);
      });
      await expect(page.locator(".pwa-latest-button")).toBeVisible();
      const mark = await list.evaluate(el => {
        const top = el.getBoundingClientRect().top;
        const row = [...el.querySelectorAll<HTMLElement>("[data-viewport-row]")].find(item => item.getBoundingClientRect().bottom > top)!;
        return { key: row.dataset.viewportRow, offset: row.getBoundingClientRect().top - top };
      });
      await page.goto("about:blank");
      await page.close();
      const reopened = await context.newPage();
      const next = await observeWire(reopened, world, { holdFirstSessionReady: true });
      await reopened.addInitScript(({ key, offset }) => {
        const samples: { ms: number; delta: number; alpha: number }[] = [];
        Object.assign(window, { samples });
        const tick = () => {
          const list = document.querySelector<HTMLElement>(".pwa-message-list");
          const row = list && [...list.querySelectorAll<HTMLElement>("[data-viewport-row]")].find(el => el.dataset.viewportRow === key);
          if (list && row) samples.push({ ms: performance.now(), delta: row.getBoundingClientRect().top - list.getBoundingClientRect().top - offset, alpha: Number(getComputedStyle(list).opacity) });
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }, mark);
      await reopened.goto(`${world.baseURL}/app`);
      expect(await reopened.evaluate(key => {
        const saved = JSON.parse(localStorage.getItem("pi-deck-session-positions") ?? "[]") as [string, {row?: string}][];
        return saved.some(([, value]) => value.row === key);
      }, mark.key)).toBe(true);
      const samples = () => reopened.evaluate(() => (window as unknown as { samples: Array<{ ms: number; delta: number; alpha: number }> }).samples);
      const syncs = () => next.sent.map(inner).filter(frame => frame?.type === "session_sync");
      await expect.poll(async () => (await samples()).length).toBeGreaterThan(2);
      expect(syncs()).toHaveLength(0);
      await expect(reopened.locator(".pwa-composer-send")).toBeDisabled();
      await expect.poll(async () => (await samples()).at(-1)?.alpha).toBe(1);
      const before = (await samples()).length;
      next.releaseFirstSessionReady();
      await expect(composer(reopened)).toBeEditable();
      await expect.poll(() => syncs().length).toBe(1);
      await composer(reopened).fill("重连保留草稿");
      next.disconnect();
      await expect.poll(() => syncs().length).toBe(2);
      await expect(composer(reopened)).toHaveValue("重连保留草稿");
      await expect.poll(async () => (await samples()).length).toBeGreaterThan(before + 10);
      const frames = await samples();
      const jumps = frames.filter(sample => Math.abs(sample.delta) > 1);
      console.info({ width, firstPaintMs: frames[0].ms, syncLimits: syncs().map(frame => frame!.limit), jumps: jumps.length });
      expect(frames.some(sample => sample.alpha > 0 && sample.alpha < 1)).toBe(true);
      expect(frames.slice(before).every(sample => sample.alpha === 1)).toBe(true);
      expect(jumps.slice(0, 3)).toEqual([]);
      expect(syncs().map(frame => frame!.limit)).toEqual([1, 1]);
      await reopened.locator(".pwa-latest-button").click();
      await expect.poll(() => reopened.locator(".pwa-message-list").evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(1);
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
