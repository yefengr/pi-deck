import { afterEach, expect, test, vi } from "vitest";
import {
  CHAT_FOOTER_SPACE_PROPERTY, COMPOSER_PANEL_SLOT_SELECTOR, OWN_SEND_START_EVENT,
  chatFooterSpace, composerInlinePanelHeight, effectiveFooterHeight,
  syncChatFooterSpace, syncChatFooterSpaceDetailed,
} from "./chat-footer-space";
import { captureOwnSendLayout, OwnSendTransition, ownSendFooterChrome, stageOwnSendInputSize } from "./own-send-transition";
import { TimelineViewportObservers } from "./timeline-viewport-observers";

/** 固定草稿、chrome 与面板尺寸，使用浏览器真实布局而非伪造 footer 外框。 */
function layout() {
  const main = document.createElement("div");
  main.className = "pwa-main";
  main.style.cssText = "display:block;position:relative;width:400px;height:500px;min-height:0;flex:none";
  main.innerHTML = `
    <div class="pwa-message-list" style="display:block;height:200px;min-height:0;flex:none;overflow:auto;box-sizing:border-box;padding:0 0 var(${CHAT_FOOTER_SPACE_PROPERTY}, 0px)">
      <div style="height:600px"></div>
    </div>
    <div class="pwa-chat-footer" style="position:relative;display:block">
      <div class="pwa-composer" style="display:block;padding:0">
        <div class="pwa-composer-panel-slot" style="height:80px"></div>
        <div style="height:40px"></div>
        <textarea class="pwa-composer-input" style="display:block;height:120px;max-height:160px;min-height:0;border:0;padding:0;box-sizing:border-box"></textarea>
      </div>
    </div>`;
  document.body.append(main);
  return {
    main,
    list: main.querySelector<HTMLDivElement>(".pwa-message-list")!,
    row: main.querySelector<HTMLElement>(".pwa-message-list > div")!,
    footer: main.querySelector<HTMLElement>(".pwa-chat-footer")!,
    slot: main.querySelector<HTMLElement>(COMPOSER_PANEL_SLOT_SELECTOR)!,
    input: main.querySelector<HTMLTextAreaElement>("textarea")!,
  };
}

function observe(list: HTMLDivElement) {
  const events = {
    geometry: vi.fn(), collapse: vi.fn(), resize: vi.fn(), interrupt: vi.fn(),
    input: vi.fn(), engage: vi.fn(), touch: vi.fn(),
  };
  const observers = new TimelineViewportObservers(list, events);
  observers.refresh();
  return { observers, events };
}

function controlledResizeObserver() {
  let emit!: (targets: Element[]) => void;
  const observed = new Set<Element>();
  const unobserve = vi.fn((target: Element) => { observed.delete(target); });
  const disconnect = vi.fn(() => observed.clear());
  vi.stubGlobal("ResizeObserver", class implements ResizeObserver {
    constructor(callback: ResizeObserverCallback) {
      emit = (targets) => callback(targets.map((target) => ({ target }) as ResizeObserverEntry), this);
    }
    observe(target: Element) { observed.add(target); }
    unobserve = unobserve;
    disconnect = disconnect;
  });
  return { emit: (targets: Element[]) => emit(targets), observed, unobserve, disconnect };
}

async function settle(frames = 4) {
  for (let index = 0; index < frames; index += 1) await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

test("footer space separates painted, current panel and effective heights and preserves its numeric API", () => {
  const { main, list, footer, slot } = layout();
  try {
    expect(footer.getBoundingClientRect().height).toBe(240);
    expect(composerInlinePanelHeight(footer)).toBe(80);
    expect(effectiveFooterHeight(footer)).toBe(160);
    expect(syncChatFooterSpaceDetailed(list, footer)).toEqual({ height: 160, changed: true });
    expect(syncChatFooterSpaceDetailed(list, footer)).toEqual({ height: 160, changed: false });
    expect(syncChatFooterSpace(list)).toBe(160);
    slot.style.height = "120.5px";
    expect(syncChatFooterSpaceDetailed(list)).toEqual({ height: 160, changed: false });
    slot.style.display = "none";
    expect(composerInlinePanelHeight(footer)).toBe(0);
    expect(effectiveFooterHeight(footer)).toBe(160);
    slot.style.display = "block";
    footer.style.height = "20px";
    expect(effectiveFooterHeight(footer)).toBe(0);
    expect(syncChatFooterSpaceDetailed(list)).toEqual({ height: 0, changed: true });
    footer.remove();
    expect(syncChatFooterSpace(list, footer)).toBe(0);
    expect(syncChatFooterSpaceDetailed(list, null)).toEqual({ height: 0, changed: false });
    slot.remove();
    expect(composerInlinePanelHeight(footer)).toBe(0);
  } finally { main.remove(); }
});

test("native panel-only resize frames keep the effective space and do not wake the coordinator", async () => {
  const { main, list, footer, slot, row } = layout();
  const { observers, events } = observe(list);
  try {
    await settle();
    events.resize.mockClear();
    for (const height of [100, 140, 60, 0, 80]) {
      slot.style.height = `${height}px`;
      await settle(2);
      expect(effectiveFooterHeight(footer)).toBe(160);
      expect(chatFooterSpace(list)).toBe(160);
    }
    expect(events.resize).not.toHaveBeenCalled();
    row.style.height = "640px";
    await expect.poll(() => events.resize.mock.calls.length).toBeGreaterThan(0);
  } finally { observers.disconnect(); main.remove(); }
});

test("native slot observation catches inverse draft changes even when the footer border box is constant", async () => {
  const { main, list, footer, slot, input } = layout();
  const { observers, events } = observe(list);
  try {
    await settle();
    events.resize.mockClear();
    const raw = footer.getBoundingClientRect().height;
    slot.style.height = "120px";
    input.style.height = "80px";
    expect(footer.getBoundingClientRect().height).toBe(raw);
    await expect.poll(() => chatFooterSpace(list)).toBe(120);
    expect(events.resize).toHaveBeenCalled();
    events.resize.mockClear();
    slot.style.height = "80px";
    input.style.height = "120px";
    expect(footer.getBoundingClientRect().height).toBe(raw);
    await expect.poll(() => chatFooterSpace(list)).toBe(160);
    expect(events.resize).toHaveBeenCalled();
  } finally { observers.disconnect(); main.remove(); }
});

test("resize batches filter only unchanged footer/slot targets, never list or row geometry", () => {
  const resize = controlledResizeObserver();
  const { main, list, footer, slot, row, input } = layout();
  const { observers, events } = observe(list);
  try {
    expect([...resize.observed]).toEqual(expect.arrayContaining([list, footer, slot, row]));
    for (const batch of [[footer], [slot], [footer, slot]]) resize.emit(batch);
    expect(events.resize).not.toHaveBeenCalled();
    for (const batch of [[list], [row], [slot, row], [footer, slot, list]]) resize.emit(batch);
    expect(events.resize).toHaveBeenCalledTimes(4);
    input.style.height = "100px";
    resize.emit([footer]);
    expect(chatFooterSpace(list)).toBe(140);
    expect(events.resize).toHaveBeenCalledTimes(5);
    slot.style.height = "100px";
    input.style.height = "80px";
    resize.emit([slot]);
    expect(chatFooterSpace(list)).toBe(120);
    expect(events.resize).toHaveBeenCalledTimes(6);
  } finally { observers.disconnect(); main.remove(); }
  expect(resize.disconnect).toHaveBeenCalled();
});

test("slot mount, replacement, removal and footer replacement refresh targets without a timeline commit", async () => {
  const resize = controlledResizeObserver();
  const { main, list, footer, slot } = layout();
  slot.remove();
  const { observers, events } = observe(list);
  try {
    footer.querySelector(".pwa-composer")!.prepend(slot);
    await settle(1);
    expect(resize.observed.has(slot)).toBe(true);
    expect(chatFooterSpace(list)).toBe(160);
    expect(events.resize).not.toHaveBeenCalled();
    const next = slot.cloneNode() as HTMLElement;
    slot.replaceWith(next);
    await settle(1);
    expect(resize.unobserve).toHaveBeenCalledWith(slot);
    expect(resize.observed.has(next)).toBe(true);
    // 外框固定时移除插槽：有效留白必须立即增长，不能等 footer 的 ResizeObserver。
    footer.style.height = "240px";
    next.remove();
    await settle(1);
    expect(resize.observed.has(next)).toBe(false);
    expect(chatFooterSpace(list)).toBe(240);
    expect(events.resize).toHaveBeenCalledTimes(1);
    const replacement = footer.cloneNode(true) as HTMLElement;
    replacement.style.height = "180px";
    footer.replaceWith(replacement);
    await settle(1);
    expect(resize.observed.has(footer)).toBe(false);
    expect(resize.observed.has(replacement)).toBe(true);
    expect(chatFooterSpace(list)).toBe(180);
    replacement.remove();
    await settle(1);
    expect(chatFooterSpace(list)).toBe(0);
  } finally { observers.disconnect(); main.remove(); }
});

test("own-send synchronously marks then dismisses the panel without bubbling and keeps every scroll read in sync", () => {
  const { main, list, footer, slot, input } = layout();
  const capture = captureOwnSendLayout(list);
  const bubble = vi.fn();
  const started = vi.fn(() => {
    expect(footer.dataset.ownSend).toBe("");
    // 模拟 MessageComposer 的同步强关：丢弃展示快照，提前 finish 也不会复现。
    slot.remove();
  });
  main.addEventListener(OWN_SEND_START_EVENT, bubble);
  footer.addEventListener(OWN_SEND_START_EVENT, started);
  expect(capture.footerHeight).toBe(160);
  expect(footer.hasAttribute("data-own-send")).toBe(false);
  expect(slot.isConnected).toBe(true);
  input.style.height = "44px";
  const transition = new OwnSendTransition(capture);
  try {
    expect(started).toHaveBeenCalledTimes(1);
    expect(bubble).not.toHaveBeenCalled();
    expect(footer.style.height).toBe("160px");
    expect(chatFooterSpace(list)).toBe(160);
    expect(ownSendFooterChrome(input)).toBe(40);
    expect(stageOwnSendInputSize(input, { height: 44, maximum: 160, overflow: "hidden" })).toBe(true);
    const reads: number[] = [];
    vi.spyOn(list, "scrollHeight", "get").mockImplementation(() => {
      expect(chatFooterSpace(list)).toBe(effectiveFooterHeight(footer));
      reads.push(chatFooterSpace(list));
      return 600 + chatFooterSpace(list);
    });
    for (const now of [0, 80, 160, 10_000]) expect(transition.advance(now).target).toBe(484);
    expect(reads[0]).toBe(160);
    expect(reads.at(-1)).toBe(84);
    transition.finish();
    expect(footer.style.height).toBe("");
    expect(footer.hasAttribute("data-own-send")).toBe(false);
    expect(footer.querySelector(COMPOSER_PANEL_SLOT_SELECTOR)).toBeNull();
    expect(chatFooterSpace(list)).toBe(84);
    expect(ownSendFooterChrome(input)).toBeNull();
    expect(stageOwnSendInputSize(input, { height: 44, maximum: 160, overflow: "hidden" })).toBe(false);
  } finally { transition.finish(); main.remove(); }
});

test("own-send natural chrome and target subtract any still-measured panel height", () => {
  const { main, list, footer, slot, input } = layout();
  // 明确保留非零测量，独立覆盖公式，不依赖另一任务实现的 data-own-send 隐藏 CSS。
  slot.style.setProperty("display", "block", "important");
  const transition = new OwnSendTransition(captureOwnSendLayout(list));
  try {
    expect(composerInlinePanelHeight(footer)).toBe(80);
    expect(ownSendFooterChrome(input)).toBe(40);
    stageOwnSendInputSize(input, { height: 44, maximum: 160, overflow: "hidden" });
    vi.spyOn(list, "scrollHeight", "get").mockImplementation(() => 600 + chatFooterSpace(list));
    expect(transition.advance(0).target).toBe(484);
    const final = transition.advance(10_000);
    expect(footer.style.height).toBe("84px");
    expect(final).toMatchObject({ finished: true, target: 484 });
  } finally { transition.finish(); main.remove(); }
});

test("own-send signals an existing footer even without a composer", () => {
  const { main, list, footer } = layout();
  footer.replaceChildren();
  const started = vi.fn();
  footer.addEventListener(OWN_SEND_START_EVENT, started);
  const transition = new OwnSendTransition(captureOwnSendLayout(list));
  try {
    expect(started).toHaveBeenCalledTimes(1);
    expect(footer.dataset.ownSend).toBe("");
  } finally { transition.finish(); main.remove(); }
});
