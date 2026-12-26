import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { relative } from "node:path";
import { expect, test, type Browser, type Page } from "playwright/test";
import { MAX_CONTROL_PAGE_ITEMS, type SessionHistoryPage } from "@pi-deck/protocol/control";
import { fillLocalHistory, leaveAndExpectReclaim, localHistoryCounts } from "./history-pressure";
import { composer, desktopNavigation, inner, observeWire, pairPage, prepareContext, selectSession, sessionRows, startLiveSession, startWorld, stopFixtureSlot, type World } from "./fixture";

const DESKTOP = { viewport: { width: 1280, height: 840 }, serviceWorkers: "block" as const, reducedMotion: "no-preference" as const };
const COUNT = 180;
const line = (n: number) => `历史段落 ${n} · 检查零 Worker 读取和分页交接。`;

/** 仅扩充临时 HOME 中已经明确停止的原生样本。实际投影、分页及缓存由产品代码完成。 */
function extendFixture(root: string, path: string, count = COUNT, content = line, forkFrom?: string) {
  expect(relative(root, path)).not.toMatch(/^\.\./);
  const last = JSON.parse(readFileSync(path, "utf8").trim().split("\n").at(-1)!);
  const parent = forkFrom ?? last.id;
  let parentId = parent;
  const entries = Array.from({ length: count }, (_, index) => {
    const id = randomUUID().slice(0, 8);
    const timestamp = Date.now() + index;
    const entry = { id, parentId, type: "message", timestamp: new Date(timestamp).toISOString(),
      message: { role: "user", content: content(index + 1), timestamp } };
    parentId = id;
    return JSON.stringify(entry);
  });
  appendFileSync(path, `${entries.join("\n")}\n`);
  return parent as string;
}

async function readingPosition(page: Page) {
  return page.locator(".pwa-message-list").evaluate(el => {
    const bounds = el.getBoundingClientRect();
    const bottom = Math.min(bounds.bottom, document.querySelector(".pwa-chat-footer")?.getBoundingClientRect().top ?? innerHeight, innerHeight);
    const top = Math.max(bounds.top, 0);
    const rows = [...el.querySelectorAll<HTMLElement>("[data-viewport-row]")];
    const row = rows.find(item => item.getBoundingClientRect().bottom > top)!;
    const height = bottom - top;
    return { screens: Math.max(0, rows.at(-1)!.getBoundingClientRect().bottom - bottom) / height, height,
      row: row.dataset.viewportRow!, offset: row.getBoundingClientRect().top - bounds.top };
  });
}

async function readAtDistance(page: Page, screens: number) {
  await page.locator(".pwa-message-list").evaluate((el, distance) => {
    const bounds = el.getBoundingClientRect();
    const bottom = Math.min(bounds.bottom, document.querySelector(".pwa-chat-footer")?.getBoundingClientRect().top ?? innerHeight, innerHeight);
    const height = bottom - Math.max(bounds.top, 0);
    const last = [...el.querySelectorAll("[data-viewport-row]")].at(-1)!;
    el.dispatchEvent(new WheelEvent("wheel", { deltaY: -height }));
    el.scrollTop += last.getBoundingClientRect().bottom - bottom - distance * height;
  }, screens);
}

async function expectNoHistoryActions(page: Page) {
  await expect(page.locator(".pwa-message-list").getByRole("button", {
    name: /^(加载更多|继续向下阅读|重试|重试加载更早的记录|重试加载后续记录)$/,
    includeHidden: true,
  })).toHaveCount(0);
}

async function clearOnlyHistory(page: Page) {
  await page.evaluate(async () => {
    if (location.hostname !== "127.0.0.1") throw new Error("test cache must stay on loopback");
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open("pi-deck");
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(["sessions", "events", "toolDetails"], "readwrite");
        for (const table of tx.objectStoreNames) tx.objectStore(table).clear();
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    } finally { db.close(); }
  });
}

async function stoppedSample(browser: Browser, world: World) {
  const writer = await browser.newContext(DESKTOP);
  let host;
  try {
    await world.cli("project", "add", world.project);
    host = await world.host(); await world.online();
    await prepareContext(writer, world);
    const page = await writer.newPage();
    const wire = await observeWire(page, world);
    await pairPage(page, world, wire);
    await startLiveSession(page, wire);
    const [slot] = await world.cli("ps");
    await stopFixtureSlot(world, slot);
    expect((await world.cli("status")).active_workers).toBe(0);
  } finally { await writer.close(); }
  const slots = world.state().slots;
  expect(slots).toHaveLength(1);
  expect(slots[0].state).toBe("stopped");
  return { slots, host };
}

test("普通长会话：从最新向上连续读取，清缓存后远距离回看直接最新，不启动 Worker 或改写原件", async ({ browser }) => {
  const world = await startWorld();
  const reader = await browser.newContext(DESKTOP);
  try {
    const { slots } = await stoppedSample(browser, world);
    const { sessionPath } = slots[0];
    extendFixture(world.scratch, sessionPath);
    const original = readFileSync(sessionPath);

    await prepareContext(reader, world);
    const fresh = await reader.newPage();
    const observed = await observeWire(fresh, world);
    const pages = () => observed.received.map(inner).filter(frame => frame?.type === "read_session_history_result" && frame.status === "ok")
      .map(frame => frame!.result as SessionHistoryPage);
    await pairPage(fresh, world, observed);
    const started = Date.now();
    await selectSession(sessionRows(desktopNavigation(fresh), "stopped"));
    const list = fresh.locator(".pwa-message-list");
    await expect(list.getByText(line(COUNT), { exact: true })).toBeVisible();
    const [latest] = pages();
    expect(latest.head_seq).toBeGreaterThanOrEqual(COUNT);
    expect(latest.events).toHaveLength(MAX_CONTROL_PAGE_ITEMS);
    expect(latest.end_seq).toBe(latest.head_seq);
    expect(pages()).toHaveLength(1);
    console.info({ firstPageMs: Date.now() - started, received: latest.events.length, head: latest.head_seq });
    for (let round = 0; round < 3; round++) {
      const before = pages().length;
      await list.evaluate(el => {
        el.dispatchEvent(new WheelEvent("wheel", { deltaY: -500 }));
        el.scrollTop = 0;
      });
      await expect.poll(() => pages().length).toBeGreaterThan(before);
      await expect(list.getByText(line(COUNT - before * MAX_CONTROL_PAGE_ITEMS - 1), { exact: true })).toBeAttached();
      await expect.poll(() => list.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
      await expectNoHistoryActions(fresh);
    }
    const partial = pages();
    for (const [i, part] of partial.entries()) {
      expect(part.snapshot_id).toBe(latest.snapshot_id);
      if (i) expect(part.end_seq + 1).toBe(partial[i - 1].start_seq);
    }
    expect(partial.at(-1)!.start_seq).toBeGreaterThan(1);
    // 气泡下方的操作行会改变一屏容纳的消息数。定位到上一页中部，确保保存的是跨页锚点。
    const earlier = list.getByText(line(COUNT - Math.floor(MAX_CONTROL_PAGE_ITEMS * 1.5)), { exact: true });
    await earlier.evaluate(el => {
      el.closest(".pwa-message-list")!.dispatchEvent(new WheelEvent("wheel", { deltaY: -500 }));
      el.scrollIntoView({ block: "center", behavior: "instant" });
    });
    await expect(earlier).toBeInViewport();
    await expect.poll(async () => (await readingPosition(fresh)).screens).toBeGreaterThan(2.9);
    await fresh.evaluate(() => window.dispatchEvent(new Event("pagehide")));
    const anchor = await fresh.evaluate(() => JSON.parse(localStorage.getItem("pi-deck-session-positions") ?? "[]").at(-1)?.[1]?.anchorEvent);
    expect(anchor.eventSeq).toBeLessThan(latest.start_seq);
    await clearOnlyHistory(fresh);
    const offset = pages().length;
    const requestsBefore = observed.sent.length;
    await fresh.reload();
    await expect(list.getByText(line(COUNT), { exact: true })).toBeInViewport();
    const restored = pages().slice(offset);
    expect(restored[0].end_seq).toBe(latest.head_seq);
    const reopenedRequests = observed.sent.slice(requestsBefore).map(inner).filter(frame => frame?.type === "read_session_history");
    expect(reopenedRequests[0]?.anchor_seq).toBeUndefined();
    expect(restored).toHaveLength(1);
    await expect.poll(async () => (await readingPosition(fresh)).screens).toBeLessThanOrEqual(0.01);
    await expectNoHistoryActions(fresh);
    const downBefore = pages().length;
    await list.focus();
    await fresh.keyboard.press("End");
    await list.evaluate(async el => {
      el.scrollTop = el.scrollHeight;
      for (let frame = 0; frame < 3; frame++) await new Promise(resolve => requestAnimationFrame(resolve));
    });
    expect(pages()).toHaveLength(downBefore);
    expect(observed.sent.map(inner).filter(frame => ["start_slot", "resume_slot", "session_hello"].includes(String(frame?.type)))).toHaveLength(0);
    expect((await world.cli("status")).active_workers).toBe(0);
    expect(world.state().slots).toEqual(slots);
    expect(readFileSync(sessionPath).equals(original)).toBe(true);
  } finally {
    await reader.close(); await world.cleanup();
  }
});

for (const changedBranch of [false, true]) test(`中断核验后停机回查恢复，待核点与本地末条分离（换支 ${changedBranch}）`, async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext(DESKTOP);
  try {
    const { slots } = await stoppedSample(browser, world);
    const { sessionPath } = slots[0];
    const forkFrom = extendFixture(world.scratch, sessionPath);
    await prepareContext(context, world);
    const page = await context.newPage();
    const resizeErrors: string[] = [];
    page.on("pageerror", error => { if (error.message.includes("ResizeObserver")) resizeErrors.push(error.message); });
    const wire = await observeWire(page, world);
    await pairPage(page, world, wire);
    await selectSession(sessionRows(desktopNavigation(page), "stopped"));
    const list = page.locator(".pwa-message-list");
    await expect(list.getByText(line(COUNT), { exact: true })).toBeInViewport();
    // 模拟核验中断留下的持久状态：待核点仍在，但本地已合入更高的记录。
    const interrupted = await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open("pi-deck");
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      try {
        const tx = db.transaction(["events", "sessions"], "readwrite");
        const done = new Promise<void>((resolve, reject) => {
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
        });
        const read = <T,>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const [events, sessions] = await Promise.all([
          read(tx.objectStore("events").getAll()), read(tx.objectStore("sessions").getAll()),
        ]);
        events.sort((a, b) => a.eventSeq - b.eventSeq);
        if (events.length < 2 || sessions.length !== 1) throw new Error("expected one bounded cached session");
        const first = events[0], last = events.at(-1)!;
        const checkpoint = { eventSeq: first.eventSeq, eventId: first.eventId };
        tx.objectStore("sessions").put({ ...sessions[0], branchCheckpoint: checkpoint });
        await done;
        return { checkpoint, highest: last.eventSeq as number, ids: events.map(row => row.eventId as string) };
      } finally { db.close(); }
    });
    await page.goto("about:blank");
    const added = 80;
    const marker = (n: number) => changedBranch ? `新分支段落 ${n} · 核对权威替换。` : line(COUNT + n);
    extendFixture(world.scratch, sessionPath, changedBranch ? COUNT + added : added, marker, changedBranch ? forkFrom : undefined);
    const original = readFileSync(sessionPath);
    const offset = wire.sent.length;
    await page.goto(`${world.baseURL}/app`);
    await expect(list.getByText(marker(changedBranch ? COUNT + added : added), { exact: true })).toBeInViewport();
    const requests = wire.sent.slice(offset).map(inner).filter(frame => frame?.type === "read_session_history");
    expect(requests.length).toBeGreaterThanOrEqual(2);
    expect(requests.length).toBeLessThanOrEqual(8);
    expect(requests[0]?.checkpoint).toEqual({ event_seq: interrupted.checkpoint.eventSeq, event_id: interrupted.checkpoint.eventId });
    const cached = await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open("pi-deck");
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      try {
        const read = <T,>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const tx = db.transaction(["events", "sessions"]);
        const [events, sessions] = await Promise.all([read(tx.objectStore("events").getAll()), read(tx.objectStore("sessions").getAll())]);
        return { ids: events.map(row => row.eventId as string), pending: sessions[0]?.branchCheckpoint };
      } finally { db.close(); }
    });
    expect(cached.pending).toBeUndefined();
    if (changedBranch) expect(cached.ids.some(id => interrupted.ids.includes(id))).toBe(false);
    else expect(cached.ids).toEqual(expect.arrayContaining(interrupted.ids));
    expect(wire.sent.slice(offset).map(inner).filter(frame => ["start_slot", "resume_slot", "session_hello"].includes(String(frame?.type)))).toHaveLength(0);
    expect((await world.cli("status")).active_workers).toBe(0);
    expect(readFileSync(sessionPath).equals(original)).toBe(true);
    expect(resizeErrors).toEqual([]);
    console.info({ changedBranch, requests: requests.length, highestBefore: interrupted.highest, cached: cached.ids.length });
  } finally { await context.close(); await world.cleanup(); }
});

for (const added of [1, 161]) test(`缓存预览上翻后，迟到的最新页保持用户新选的阅读行，不追加定位请求（新增 ${added} 条）`, async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext(DESKTOP);
  try {
    const { slots } = await stoppedSample(browser, world);
    const { sessionPath } = slots[0];
    extendFixture(world.scratch, sessionPath);
    await prepareContext(context, world);
    const page = await context.newPage();
    let hold = false;
    let release: (() => void) | undefined;
    const wire = await observeWire(page, world, { deliverHistory(result, deliver) {
      if (!hold) { deliver(); return; }
      expect(result.checkpoint_match).toBe(true);
      release = deliver;
    } });
    await pairPage(page, world, wire);
    await selectSession(sessionRows(desktopNavigation(page), "stopped"));
    const list = page.locator(".pwa-message-list");
    const up = () => list.evaluate(el => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -500 }));
      el.scrollTop = 0;
    });
    const last = list.getByText(line(COUNT), { exact: true });
    await expect(last).toBeInViewport();
    await up();
    const previous = list.getByText(line(COUNT - MAX_CONTROL_PAGE_ITEMS - 15), { exact: true });
    await expect(previous).toBeAttached();
    await page.locator(".pwa-latest-button").click();
    await expect.poll(() => list.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(1);
    await page.goto("about:blank");
    extendFixture(world.scratch, sessionPath, added, n => line(COUNT + n));
    const start = wire.sent.length;
    const receivedStart = wire.received.length;
    hold = true;
    await page.goto(`${world.baseURL}/app`);
    await expect(last).toBeInViewport();
    await expect.poll(() => !!release).toBe(true);
    await up();
    await expect(previous).toBeAttached();
    await previous.evaluate(el => {
      const list = el.closest(".pwa-message-list")!;
      list.dispatchEvent(new WheelEvent("wheel", { deltaY: -400 }));
      list.scrollTop += el.getBoundingClientRect().top - list.getBoundingClientRect().top - 100;
    });
    await expect(previous).toBeInViewport();
    // 只观察正在读的正文行，不主动触发 pagehide 保存位置或结束滚动。
    const mark = await previous.evaluate(el => {
      const row = el.closest("[data-viewport-row]")!;
      return { row: row.getAttribute("data-viewport-row")!, rowOffsetTop: row.getBoundingClientRect().top - el.closest(".pwa-message-list")!.getBoundingClientRect().top };
    });
    const samples = await list.evaluateHandle((el, key: string) => {
      const offsets: (number | null)[] = [];
      let frame = 0;
      const record = () => {
        const row = [...el.querySelectorAll("[data-viewport-row]")].find(r => r.getAttribute("data-viewport-row") === key);
        offsets.push(row ? row.getBoundingClientRect().top - el.getBoundingClientRect().top : null);
        frame = requestAnimationFrame(record);
      };
      record();
      return () => { cancelAnimationFrame(frame); return offsets; };
    }, mark.row);
    hold = false;
    release!();
    const newest = list.getByText(line(COUNT + added), { exact: true });
    await expect(newest).toBeAttached();
    await expectNoHistoryActions(page);
    const offsets = await samples.evaluate(async stop => {
      for (let frame = 0; frame < 10; frame++) await new Promise(resolve => requestAnimationFrame(resolve));
      return stop();
    });
    expect(offsets.length).toBeGreaterThan(10);
    const maxDelta = Math.max(...offsets.map(top => top === null ? Infinity : Math.abs(top - mark.rowOffsetTop)));
    console.info({ added, frames: offsets.length, maxDelta });
    expect(maxDelta, JSON.stringify(offsets)).toBeLessThanOrEqual(1);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("pi-deck-session-positions") ?? "[]").at(-1)?.[1]);
    expect(saved.following).toBe(false);
    expect(saved.anchorEvent.eventSeq).toBeLessThan(COUNT - MAX_CONTROL_PAGE_ITEMS);
    await expect(previous).toBeInViewport();
    const requests = wire.sent.slice(start).map(inner).filter(frame => frame?.type === "read_session_history");
    expect(requests.length).toBeGreaterThan(0);
    expect(requests[0]?.anchor_seq).toBeUndefined();
    const pages = (frames: typeof wire.received) => frames.map(inner)
      .filter(frame => frame?.type === "read_session_history_result" && frame.status === "ok")
      .map(frame => frame!.result as SessionHistoryPage);
    const cached = pages(wire.received.slice(0, receivedStart));
    const returned = pages(wire.received.slice(receivedStart));
    const head = cached[0].head_seq + added;
    expect(returned[0]).toMatchObject({ checkpoint_match: true, head_seq: head, end_seq: head });
    // 回包可以跨过已核实的本地段；逐条核对跨过的事件及最终正文，不能把网络页当成全部历史。
    const ids = new Map(cached.flatMap(part => part.events.map(event => [event.event_seq!, event.event_id] as const)));
    const firstCached = Math.min(...ids.keys());
    let next = head;
    for (const part of returned) {
      expect(part.snapshot_id).toBe(returned[0].snapshot_id);
      expect(part.end_seq).toBe(next);
      for (const event of part.events) {
        if (ids.has(event.event_seq!)) expect(event.event_id).toBe(ids.get(event.event_seq!));
        ids.set(event.event_seq!, event.event_id);
      }
      next = part.start_seq - 1;
      while (ids.has(next)) next--;
    }
    const expectedRows = Array.from({ length: head - firstCached + 1 }, (_, i) => ids.get(firstCached + i));
    expect(expectedRows).not.toContain(undefined);
    const rendered = await list.locator(".pwa-user-row").evaluateAll(rows => rows.map(row => row.getAttribute("data-viewport-row")));
    expect(rendered.slice(-expectedRows.length)).toEqual(expectedRows);
    const beforeLatest = requests.length;
    await page.locator(".pwa-latest-button").click();
    await expect(newest).toBeInViewport();
    expect(wire.sent.slice(start).map(inner).filter(frame => frame?.type === "read_session_history")).toHaveLength(beforeLatest);
    expect((await world.cli("status")).active_workers).toBe(0);
  } finally { await context.close(); await world.cleanup(); }
});

test("同序号换支后，重开仅保留新分支的正文和缓存", async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext(DESKTOP);
  try {
    const { slots } = await stoppedSample(browser, world);
    const { sessionPath, session_id } = slots[0];
    const fork = extendFixture(world.scratch, sessionPath, COUNT, n => `旧分支 ${n}`);
    await prepareContext(context, world);
    const page = await context.newPage();
    const wire = await observeWire(page, world);
    const pages = () => wire.received.map(inner).filter(frame => frame?.type === "read_session_history_result" && frame.status === "ok")
      .map(frame => frame!.result as SessionHistoryPage);
    await pairPage(page, world, wire);
    await selectSession(sessionRows(desktopNavigation(page), "stopped"));
    const list = page.locator(".pwa-message-list");
    await expect(list.getByText(`旧分支 ${COUNT}`, { exact: true })).toBeInViewport();
    await list.evaluate(el => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -500 }));
      el.scrollTop = 0;
    });
    await expect.poll(() => pages().length).toBe(2);
    await expect.poll(() => list.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    const beforeReopen = pages().length;
    await page.goto("about:blank");
    extendFixture(world.scratch, sessionPath, COUNT, n => `新分支 ${n}`, fork);
    const original = readFileSync(sessionPath);
    await page.goto(`${world.baseURL}/app`);
    await expect(list.getByText(`新分支 ${COUNT}`, { exact: true })).toBeInViewport();
    await expect(list).not.toContainText("旧分支");
    const prior = pages()[0];
    const reopened = pages().slice(beforeReopen);
    const checked = reopened[0], latest = reopened.at(-1)!;
    expect(checked.checkpoint_match).toBe(false);
    expect(latest.head_seq).toBe(prior.head_seq);
    expect(latest.leaf_id).not.toBe(prior.leaf_id);
    expect(latest.events.at(-1)?.event_id).not.toBe(prior.events.at(-1)?.event_id);
    const cached = await localHistoryCounts(page, session_id);
    expect(cached.eventIds).toEqual([...new Set(reopened.flatMap(part => part.events.map(e => e.event_id)))].sort());
    expect((await world.cli("status")).active_workers).toBe(0);
    expect(readFileSync(sessionPath).equals(original)).toBe(true);
  } finally { await context.close(); await world.cleanup(); }
});

for (const width of [390, 1280]) test(`键盘向上连续读到历史开头，正文没有隐藏分页入口且不抢焦点 (${width}px)`, async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext(DESKTOP);
  try {
    const { slots } = await stoppedSample(browser, world);
    const count = 2 * MAX_CONTROL_PAGE_ITEMS;
    extendFixture(world.scratch, slots[0].sessionPath, count);
    await prepareContext(context, world);
    const page = await context.newPage();
    let hold = false;
    let release: (() => void) | undefined;
    const wire = await observeWire(page, world, { deliverHistory(_result, deliver) {
      if (hold) release = deliver;
      else deliver();
    } });
    const pages = () => wire.received.map(inner).filter(frame => frame?.type === "read_session_history_result" && frame.status === "ok")
      .map(frame => frame!.result as SessionHistoryPage);
    await pairPage(page, world, wire);
    await selectSession(sessionRows(desktopNavigation(page), "stopped"));
    const list = page.locator(".pwa-message-list");
    const last = list.getByText(line(count), { exact: true });
    await expect(last).toBeInViewport();
    await page.setViewportSize({ width, height: DESKTOP.viewport.height });
    await expect(last).toBeInViewport();
    await expectNoHistoryActions(page);
    await list.focus();
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement?.closest(".pwa-earlier"))).toBeNull();
    await expectNoHistoryActions(page);
    for (const key of ["PageUp", "ArrowUp"]) {
      const before = pages().length;
      hold = true;
      await list.focus();
      // 仅设置按键起点，不模拟鼠标拖动；拖动本身也会触发补页。
      const beforeKey = wire.sent.map(inner).filter(frame => frame?.type === "read_session_history").length;
      const atTop = key === "ArrowUp";
      await list.evaluate(async (el, top) => {
        // 先用一次原地按放解除上一页的锚点保护，松开之后才设置测试起点。
        el.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "mouse" }));
        window.dispatchEvent(new PointerEvent("pointerup", { pointerType: "mouse" }));
        el.scrollTop = top ? 0 : el.clientHeight;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }, atTop);
      expect(await list.evaluate(el => el.scrollTop)).toBe(atTop ? 0 : await list.evaluate(el => el.clientHeight));
      expect(wire.sent.map(inner).filter(frame => frame?.type === "read_session_history")).toHaveLength(beforeKey);
      await page.keyboard.press(key);
      await expect.poll(() => !!release).toBe(true);
      await list.evaluate(async el => {
        let previous = el.scrollTop, stable = 0;
        for (let frame = 0; frame < 120; frame++) {
          await new Promise(resolve => requestAnimationFrame(resolve));
          stable = el.scrollTop === previous ? stable + 1 : 0;
          previous = el.scrollTop;
          if (stable === 3) return;
        }
        throw new Error("keyboard scrolling did not settle");
      });
      const mark = await readingPosition(page);
      const offsets = await list.evaluateHandle((el, row: string) => {
        const values: (number | null)[] = [];
        let frame = 0;
        const record = () => {
          const item = [...el.querySelectorAll<HTMLElement>("[data-viewport-row]")].find(item => item.dataset.viewportRow === row);
          values.push(item ? item.getBoundingClientRect().top - el.getBoundingClientRect().top : null);
          frame = requestAnimationFrame(record);
        };
        record();
        return () => { cancelAnimationFrame(frame); return values; };
      }, mark.row);
      hold = false;
      release!();
      release = undefined;
      await expect.poll(() => pages().length).toBeGreaterThan(before);
      await expect.poll(() => list.evaluate(el => el.getAttribute("data-scroll-hold"))).not.toBe("true");
      const samples = await offsets.evaluate(async stop => {
        for (let frame = 0; frame < 10; frame++) await new Promise(resolve => requestAnimationFrame(resolve));
        return stop();
      });
      expect(samples.every(offset => offset !== null && Math.abs(offset - mark.offset) <= 1), JSON.stringify(samples)).toBe(true);
      await expect(list).toBeFocused();
      await expectNoHistoryActions(page);
    }
    const loaded = pages();
    for (let index = 1; index < loaded.length; index++) expect(loaded[index].end_seq + 1).toBe(loaded[index - 1].start_seq);
    await expect.poll(() => pages().at(-1)?.start_seq).toBe(1);
    await expect(list.getByText(line(1), { exact: true })).toBeAttached();
    expect((await world.cli("status")).active_workers).toBe(0);
  } finally { await context.close(); await world.cleanup(); }
});

test("关闭后按真实距底测距：近处保留，远处无新增或新增 30、31、161 条都直接最新", async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext(DESKTOP);
  try {
    const { slots } = await stoppedSample(browser, world);
    const { sessionPath } = slots[0];
    extendFixture(world.scratch, sessionPath);
    await prepareContext(context, world);
    let page = await context.newPage();
    let wire = await observeWire(page, world);
    await pairPage(page, world, wire);
    await selectSession(sessionRows(desktopNavigation(page), "stopped"));
    const pages = () => wire.received.map(inner).filter(frame => frame?.type === "read_session_history_result" && frame.status === "ok")
      .map(frame => frame!.result as SessionHistoryPage);
    let count = COUNT;
    await expect(page.getByText(line(count), { exact: true })).toBeInViewport();
    let head = pages().at(-1)!.head_seq;
    await readAtDistance(page, 1.25);
    await expect.poll(async () => Math.abs((await readingPosition(page)).screens - 1.25)).toBeLessThanOrEqual(0.01);
    const near = await readingPosition(page);
    await page.goto("about:blank");
    await page.close();
    page = await context.newPage();
    wire = await observeWire(page, world);
    await page.goto(`${world.baseURL}/app`);
    await expect(page.locator(".pwa-message-list [data-viewport-row]").first()).toBeVisible();
    await expect.poll(() => pages().length).toBeGreaterThan(0);
    await expect.poll(async () => (await readingPosition(page)).row).toBe(near.row);
    await expect.poll(async () => Math.abs((await readingPosition(page)).offset - near.offset)).toBeLessThanOrEqual(1);
    expect(pages()[0].end_seq).toBe(head);
    await expectNoHistoryActions(page);
    const nearRequests = wire.sent.filter(frame => inner(frame)?.type === "read_session_history").length;
    await page.locator(".pwa-latest-button").click();
    await expect(page.getByText(line(count), { exact: true })).toBeInViewport();
    expect(wire.sent.filter(frame => inner(frame)?.type === "read_session_history")).toHaveLength(nearRequests);
    for (const added of [0, 30, 31, 161]) {
      const list = page.locator(".pwa-message-list");
      await list.evaluate(el => {
        el.dispatchEvent(new WheelEvent("wheel", { deltaY: -500 }));
        el.scrollTop = 0;
      });
      await expect.poll(() => list.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
      await readAtDistance(page, 3);
      await expect.poll(async () => (await readingPosition(page)).screens).toBeGreaterThan(2.9);
      await expect(page.locator(".pwa-latest-button")).toBeVisible();
      const mark = await page.evaluate(() => {
        window.dispatchEvent(new Event("pagehide"));
        return JSON.parse(localStorage.getItem("pi-deck-session-positions") ?? "[]").at(-1)?.[1];
      });
      expect(mark.anchorEvent.eventSeq).toBeLessThan(head);
      await page.close();
      extendFixture(world.scratch, sessionPath, added, n => line(count + n));
      count += added;
      head += added;
      page = await context.newPage();
      wire = await observeWire(page, world);
      await page.goto(`${world.baseURL}/app`);
      await expect.poll(() => pages().length).toBeGreaterThan(0);
      await expect(page.getByText(line(count), { exact: true })).toBeInViewport();
      await expect.poll(async () => (await readingPosition(page)).screens).toBeLessThanOrEqual(0.01);
      await expect(page.locator(".pwa-latest-button")).toHaveCount(0);
      await expectNoHistoryActions(page);
      expect(pages()).toHaveLength(1);
      expect(pages()[0].end_seq).toBe(head);
      expect(pages()[0].checkpoint_match).toBe(true);
      expect(wire.sent.map(inner).find(frame => frame?.type === "read_session_history")?.anchor_seq).toBeUndefined();
      console.info({ added, head, oldAnchor: mark.anchorEvent.eventSeq, pages: pages().length, screens: (await readingPosition(page)).screens });
      await page.goto("about:blank");
      await page.close();
      extendFixture(world.scratch, sessionPath, added, n => line(count + n));
      count += added;
      head += added;
      page = await context.newPage();
      wire = await observeWire(page, world);
      await page.goto(`${world.baseURL}/app`);
      await expect.poll(() => pages().length).toBeGreaterThan(0);
      await expect(page.getByText(line(count), { exact: true })).toBeInViewport();
      await expect(page.locator(".pwa-latest-button")).toHaveCount(0);
      expect(pages().map(p => p.end_seq)).toEqual([head]);
    }
    expect((await world.cli("status")).active_workers).toBe(0);
  } finally { await context.close(); await world.cleanup(); }
});

test("真实淘汰：另一页回看时保留，离开后整段回收，离线上线从最新重新向上读到旧行", async ({ browser }) => {
  const world = await startWorld();
  const reader = await browser.newContext(DESKTOP);
  try {
    const { slots, host } = await stoppedSample(browser, world);
    const { sessionPath, session_id: session } = slots[0];
    extendFixture(world.scratch, sessionPath);
    const original = readFileSync(sessionPath);
    await prepareContext(reader, world);
    const page = await reader.newPage();
    const wire = await observeWire(page, world);
    await pairPage(page, world, wire);
    await selectSession(sessionRows(desktopNavigation(page), "stopped"));
    const list = page.locator(".pwa-message-list");
    await expect(list.getByText(line(COUNT), { exact: true })).toBeVisible();
    for (const n of [1, 2, 3]) {
      await list.evaluate(el => { el.dispatchEvent(new WheelEvent("wheel", { deltaY: -500 })); el.scrollTop = 0; });
      await expect(list.getByText(line(COUNT - n * MAX_CONTROL_PAGE_ITEMS - 1), { exact: true })).toBeVisible();
      await expect.poll(() => list.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    }
    await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
    const position = () => page.evaluate(() => JSON.parse(localStorage.getItem("pi-deck-session-positions") ?? "[]").at(-1)?.[1]?.anchorEvent);
    const anchor = await position();
    expect(anchor.eventSeq).toBeLessThan(COUNT - MAX_CONTROL_PAGE_ITEMS);
    await fillLocalHistory(page, world.device);
    const other = await reader.newPage();
    const observer = await observeWire(other, world);
    await other.goto(`${world.baseURL}/app`);
    await expect(other.locator(".pwa-message-list")).toBeVisible();
    await desktopNavigation(other).getByTestId("chat-new").click();
    await expect.poll(() => observer.sent.map(inner).some(frame => frame?.type === "list_slots" && frame.slot_ids), { timeout: 25_000 }).toBe(true);
    expect(await localHistoryCounts(page, session)).toMatchObject({ total: 101, target: 128, guarded: true });
    expect([...wire.sent, ...observer.sent].map(inner).some(frame => frame?.type === "verify_session_history")).toBe(false);
    await page.bringToFront();
    await leaveAndExpectReclaim(page, session, [wire, observer]);
    expect(await position()).toEqual(anchor);
    await other.close();
    await host.stop();
    const offline = sessionRows(desktopNavigation(page), "device_offline");
    const readOfflinePages = async () => {
      await expect(offline).toHaveCount(32);
      const navigation = desktopNavigation(page).locator(".pwa-navigation-scroll");
      await navigation.hover();
      for (const count of [64, 96, 101]) {
        await page.mouse.wheel(0, 3000);
        await expect(offline).toHaveCount(count);
      }
    };
    await readOfflinePages();
    await page.reload();
    await readOfflinePages();
    const evicted = await localHistoryCounts(page, session);
    expect(evicted).toMatchObject({ total: 100, target: 0, offlineSlot: true });
    await selectSession(offline.filter({ has: page.getByRole("button", { name: evicted.offlineTitle, exact: true }) }));
    await expect(page.getByText("本地暂无历史缓存，电脑上线后可重新读取。", { exact: true })).toBeVisible();
    await expect(page.getByPlaceholder("无法发送消息")).toBeDisabled();
    const offset = wire.sent.length;
    const replies = wire.received.length;
    await world.host(); await world.online();
    await expect(list.getByText(line(COUNT), { exact: true })).toBeInViewport();
    expect(wire.sent.slice(offset).map(inner).find(frame => frame?.type === "read_session_history")?.anchor_seq).toBeUndefined();
    await expect(composer(page)).toBeEditable();
    await expectNoHistoryActions(page);
    const restored = await localHistoryCounts(page, session);
    expect(restored).toMatchObject({ total: 101, guarded: true, target: MAX_CONTROL_PAGE_ITEMS });
    const received = () => wire.received.slice(replies).map(inner).filter(frame => frame?.type === "read_session_history_result" && frame.status === "ok")
      .map(frame => frame!.result as SessionHistoryPage);
    expect(received()).toHaveLength(1);
    expect(received()[0].end_seq).toBe(received()[0].head_seq);
    const includesOldRow = () => received().some(part => part.events.some(event => event.event_seq === anchor.eventSeq && event.event_id === anchor.eventId));
    for (let round = 0; round < 6 && !includesOldRow(); round++) {
      const before = received().length;
      await list.evaluate(el => { el.dispatchEvent(new WheelEvent("wheel", { deltaY: -500 })); el.scrollTop = 0; });
      await expect.poll(() => received().length).toBeGreaterThan(before);
      await expect.poll(() => list.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
      await expectNoHistoryActions(page);
    }
    expect(includesOldRow()).toBe(true);
    for (let index = 1; index < received().length; index++) expect(received()[index].end_seq + 1).toBe(received()[index - 1].start_seq);
    const reread = await localHistoryCounts(page, session);
    expect(reread.eventIds).toContain(anchor.eventId);
    console.info({ retained: 128, evicted: evicted.target, restored: restored.target, reread: reread.target, anchor: anchor.eventSeq });
    expect(wire.sent.map(inner).some(frame => ["start_slot", "resume_slot", "session_hello"].includes(String(frame?.type)))).toBe(false);
    expect((await world.cli("status")).active_workers).toBe(0);
    expect(readFileSync(sessionPath).equals(original)).toBe(true);
  } finally { await reader.close(); await world.cleanup(); }
});

test("弱网大事件：5 秒停止、迟到片不入库，主动重试从上一安全片继续，断线重连只读缓存", async ({ browser }) => {
  const world = await startWorld();
  const reader = await browser.newContext(DESKTOP);
  try {
    const { slots } = await stoppedSample(browser, world);
    const { sessionPath } = slots[0];
    const marker = "只允许完整展示的末尾标记";
    extendFixture(world.scratch, sessionPath, 1, () => "a ".repeat(150 * 1024) + marker);
    const original = readFileSync(sessionPath);
    await prepareContext(reader, world);
    const page = await reader.newPage();
    const pieces: number[] = [];
    let delayed: (() => void) | undefined;
    let holdAgain = false;
    const wire = await observeWire(page, world, { deliverHistory(result, deliver) {
      const part = result.fragments[0];
      if (part) pieces.push(part.index);
      // 分摊延迟，避免单片停留超过真实 Relay 夹具的 3200ms credit 截止而触发换连接。
      if (part && pieces.length < 4) { setTimeout(deliver, 850); return; }
      if (holdAgain || part && pieces.length === 4) { delayed = deliver; return; }
      deliver();
    } });
    await pairPage(page, world, wire);
    const stored = () => page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open("pi-deck");
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      try {
        return await new Promise<number>((resolve, reject) => {
          const count = db.transaction("events").objectStore("events").count();
          count.onsuccess = () => resolve(count.result);
          count.onerror = () => reject(count.error);
        });
      } finally { db.close(); }
    });
    const started = Date.now();
    await selectSession(sessionRows(desktopNavigation(page), "stopped"));
    await expect(page.getByText("正在读取会话历史…", { exact: true })).toBeVisible();
    const retry = page.getByRole("button", { name: "重试", exact: true });
    // 5 秒预算到期与 Relay 回收未确认帧之间不足一秒，避免断言的退避间隔错过可见窗口。
    await expect.poll(() => retry.isVisible(), { intervals: [50], timeout: 7500 }).toBe(true);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(4900);
    expect(pieces).toEqual([0, 1, 2, 3]);
    expect(await stored()).toBe(0);
    delayed!();
    delayed = undefined;
    await expect(page.locator(".pwa-user-row")).toHaveCount(0);
    await retry.click();
    const list = page.locator(".pwa-message-list");
    await expect(list).toContainText(marker);
    await expect(retry).not.toBeVisible();
    expect(pieces).toEqual([0, 1, 2, 3, 3, 4, 5, 6, 7, 8, 9]);
    expect(await stored()).toBeGreaterThan(0);
    console.info({ clickToRetryVisibleMs: elapsed, pieces });
    holdAgain = true;
    wire.disconnect();
    await expect.poll(() => pieces.length).toBeGreaterThan(11);
    await expect(list).toContainText(marker);
    expect(pieces.at(-1)).toBe(0);
    holdAgain = false;
    delayed!();
    await expect.poll(() => pieces.at(-1)).toBe(9);
    await expect(list).toContainText(marker);
    expect(wire.sent.map(inner).filter(frame => ["start_slot", "resume_slot", "session_hello"].includes(String(frame?.type)))).toHaveLength(0);
    expect((await world.cli("status")).active_workers).toBe(0);
    expect(world.state().slots).toEqual(slots);
    expect(readFileSync(sessionPath).equals(original)).toBe(true);
  } finally { await reader.close(); await world.cleanup(); }
});
