import { useState } from "react";
import { finishCssTransitions } from "@/test/browser/motion";
import { flushSync } from "react-dom";
import { afterEach, expect, test, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import { useTimelineViewport, type TimelineViewport } from "@/lib/pwa/use-timeline-viewport";
import { activityFollowSpace } from "@/lib/pwa/timeline-follow-motion";
import type { OperationHint } from "@/lib/pwa/operation-feedback";
import { resetTextSizeStateForTest, setTextSize, TEXT_SIZE_STORAGE_KEY } from "@/lib/ui/text-size";
import type { TimelineViewItem } from "@/lib/pwa/timeline-runtime";
import { MessageComposer } from "./message-composer";
import { QueuedMessages } from "./queued-messages";
import type { ComposerAttachmentItem } from "./attachment-cards";
import { MessageList } from "./message-list";
import { PwaAppShell } from "./pwa-app-shell";
import { PwaUiProvider } from "./pwa-ui-provider";
import { applyStandaloneRules } from "@/test/browser/standalone";

const longCommandList = Array.from({ length: 24 }, (_, index) => ({ name: `command-${index}`, source: "extension" as const }));
const queuedItems = Array.from({ length: 3 }, (_, index) => ({ id: String(index), text: `Message ${index}`, status: "Queued", canManage: false }));

const items: TimelineViewItem[] = Array.from({ length: 5 }, (_, index) => ({
  kind: "event", event: {
    session_id: "keyboard", leaf_id: "generation", event_id: `answer-${index}`, group_id: `answer-${index}`,
    timestamp: 1, kind: "assistant", status: "complete",
    blocks: [{ type: "text", text: Array.from({ length: 12 }, (_, paragraph) => `Answer ${index}, paragraph ${paragraph}: this text stays readable while the input and keyboard change height.`).join("\n\n") }],
  },
}));

const shortItems: TimelineViewItem[] = [{
  kind: "event", event: {
    session_id: "keyboard", leaf_id: "generation", event_id: "short-answer", group_id: "short-answer",
    timestamp: 1, kind: "assistant", status: "complete",
    blocks: [{ type: "text", text: "One short answer." }],
  },
}];

class ViewportMock extends EventTarget {
  width = window.innerWidth;
  height = window.innerHeight;
  offsetTop = 0;
  scale = 1;
  change(values: Partial<Pick<ViewportMock, "height" | "offsetTop" | "scale">>, event = "resize") {
    Object.assign(this, values);
    this.dispatchEvent(new Event(event));
  }
}

async function settle() {
  for (let frame = 0; frame < 6; frame += 1) await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
}

async function renderWorkspace(initialDraft = "", withQueue = false, timelineItems = items) {
  let changeDraft!: (text: string) => void;
  let changeAttachment!: (value: ComposerAttachmentItem | null) => void;
  let changeHint!: (value: OperationHint | null) => void;
  let changeQueue!: (value: typeof queuedItems) => void;
  let timeline!: TimelineViewport;
  function Harness() {
    const [draft, setDraft] = useState(initialDraft);
    const [attachment, setAttachment] = useState<ComposerAttachmentItem | null>(null);
    const [hint, setHint] = useState<OperationHint | null>(null);
    const [queue, setQueue] = useState(queuedItems);
    changeDraft = setDraft;
    changeAttachment = setAttachment;
    changeHint = setHint;
    changeQueue = setQueue;
    timeline = useTimelineViewport(timelineItems);
    return <PwaAppShell runtimeNotice={null}><div className="pwa-root">
      <div className="pwa-layout">
        <div className="pwa-desktop-navigation"><aside className="pwa-sidebar">Sessions</aside></div>
        <main className="pwa-main">
          <header className="pwa-title-bar">Pi Deck</header>
          <MessageList items={timelineItems} hasEarlier={false} listRef={timeline.messageListRef} bottomSentinelRef={timeline.bottomSentinelRef} onScroll={timeline.handleScroll} />
          <div className="pwa-chat-footer"><MessageComposer
            attachments={attachment ? [attachment] : []} canAttach sendingAttachments={false} operationHint={hint} isOnline isWorking={false} stopping={false}
            draft={draft} onDraftChange={setDraft} onSend={() => {}} onStop={() => {}} onAddFiles={() => {}} onRemoveAttachment={() => setAttachment(null)} onRetryAttachment={() => {}}
            commandModels={[]} commandCurrentModel={null} commandCurrentModelFallback={null} commandThinking="off" commandPendingAction={null}
            commands={withQueue ? longCommandList : undefined}
            onCompactSession={() => {}} onSetModel={() => {}} onSetThinking={() => {}} onCommandsOpen={() => {}}
            queuedDrawer={withQueue ? <QueuedMessages items={queue} isOnline onInsert={() => {}} onCancel={() => {}} /> : null}
          /></div>
        </main>
      </div>
    </div></PwaAppShell>;
  }
  const screen = await render(<PwaUiProvider><Harness /></PwaUiProvider>);
  await settle();
  const input = screen.getByPlaceholder("Message your agent…").element() as HTMLTextAreaElement;
  const list = document.querySelector<HTMLElement>(".pwa-message-list")!;
  const shell = document.querySelector<HTMLElement>(".pwa-app-shell")!;
  return {
    screen, input, list, shell, timeline: () => timeline,
    setHint: (value: OperationHint | null) => { flushSync(() => changeHint(value)); },
    setQueueCount: (count: number) => { flushSync(() => changeQueue(queuedItems.slice(0, count))); },
    draft: async (text: string) => { flushSync(() => changeDraft(text)); await settle(); },
    // 附件行的高度随进出过渡，等过渡结束再断言稳定布局。
    attachment: async (value: ComposerAttachmentItem | null) => {
      flushSync(() => changeAttachment(value));
      await settle();
      await finishCssTransitions();
      await settle();
    },
    /** 只提交、不等待过渡，供逐帧采样。 */
    setAttachment: (value: ComposerAttachmentItem | null) => { flushSync(() => changeAttachment(value)); },
  };
}

const sixLineHeight = (input: HTMLElement) => {
  const style = getComputedStyle(input);
  return 6 * parseFloat(style.lineHeight) + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
};
const bottomGap = (list: HTMLElement) => list.scrollHeight - list.clientHeight - list.scrollTop;
const draftAttachment: ComposerAttachmentItem = { id: "attachment", fileName: "Attachment", byteLength: 1024, status: "draft" };
/** 附件行进出的过渡时长（collapse-in 400ms）加余量；采样窗口只覆盖一次过渡。 */
const GROW_SAMPLE_MS = 520;
async function sampleFrames(sample: () => void, settled?: () => boolean) {
  const start = performance.now();
  while (performance.now() - start < GROW_SAMPLE_MS) {
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    sample();
    if (settled?.()) return;
  }
}
const offset = (node: Element, list: Element) => node.getBoundingClientRect().top - list.getBoundingClientRect().top;

async function sampleComposerMotion(footer: HTMLElement, sample: () => void, completed = () => true) {
  let quietFrames = 0;
  await sampleFrames(sample, () => {
    // 忽略转圈等无限动画；多观察两帧，以覆盖挂载后启动的过渡及其末帧布局同步。
    const moving = footer.getAnimations({ subtree: true }).some(animation =>
      (animation.pending || animation.playState === "running") && Number.isFinite(animation.effect?.getComputedTiming().endTime));
    quietFrames = moving || !completed() ? 0 : quietFrames + 1;
    return quietFrames >= 3;
  });
  expect(quietFrames, "Composer motion settled").toBeGreaterThanOrEqual(3);
}

function preserveReading(view: Awaited<ReturnType<typeof renderWorkspace>>, paragraph: Element) {
  const { list, input } = view;
  const main = input.closest<HTMLElement>(".pwa-main")!;
  const geometry = () => {
    const style = getComputedStyle(list);
    const draft = input.getBoundingClientRect();
    return {
      footerSpace: parseFloat(style.getPropertyValue("--pwa-chat-footer-space")),
      bottomPadding: parseFloat(style.paddingBottom),
      scrollPadding: parseFloat(style.scrollPaddingBottom),
      listHeight: list.clientHeight,
      scrollRange: list.scrollHeight - list.clientHeight,
      scrollTop: list.scrollTop,
      paragraphOffset: offset(paragraph, list),
      draftTop: draft.top,
      draftHeight: draft.height,
    };
  };
  const before = geometry();
  const { followingOutput } = view.timeline();
  const budget = main.dataset.composerBudget;
  return (label: string) => {
    const current = geometry();
    for (const key of Object.keys(before) as (keyof typeof before)[]) {
      expect(Math.abs(current[key] - before[key]), `${label}: ${key}`).toBeLessThanOrEqual(1);
    }
    expect(view.timeline().followingOutput, label).toBe(followingOutput);
    expect(main.dataset.composerBudget, label).toBe(budget);
  };
}

const liveHint = () => document.querySelector<HTMLElement>(".pwa-composer-hint");
const queueSurface = () => document.querySelector<HTMLElement>(".pwa-queued-messages");
const top = (element: Element) => element.getBoundingClientRect().top;
const reconnectingHint: OperationHint = { text: "Reconnecting…", tone: "running", busy: true, transitionKey: "connecting" };
function checkHintPlacement(hint: HTMLElement, card: HTMLElement, safeTop: number, label: string) {
  expect(hint.closest(".pwa-composer"), label).toBe(card.closest(".pwa-composer"));
  expect(card.contains(hint), label).toBe(false);
  const queue = queueSurface();
  // 新行加入时 FLIP 先裁掉新增的那段；完整边框不是这一帧可见的上沿。
  const clipped = queue && getComputedStyle(queue).clipPath.match(/^inset\(([\d.]+)px/);
  const limit = Math.min(top(card), queue ? top(queue) + Number(clipped?.[1] ?? 0) : top(card));
  const box = hint.getBoundingClientRect();
  if (box.height <= 1) return;
  expect(box.top, label).toBeGreaterThanOrEqual(safeTop - 1);
  expect(box.bottom, label).toBeLessThanOrEqual(limit + 1);
  const action = hint.querySelector("button");
  if (!action) return;
  const { top: y, left: x, bottom, width, height } = action.getBoundingClientRect();
  expect(y, label).toBeGreaterThanOrEqual(safeTop - 1);
  expect(bottom, label).toBeLessThanOrEqual(limit + 1);
  expect(height, label).toBeGreaterThanOrEqual(44 - 1);
  expect(action.contains(document.elementFromPoint(x + width / 2, y + height / 2)), label).toBe(true);
}

afterEach(async () => {
  vi.unstubAllGlobals();
  window.localStorage.removeItem(TEXT_SIZE_STORAGE_KEY);
  resetTextSizeStateForTest();
  await page.viewport(1280, 900);
});

test.each([390, 767, 768, 1440])("grows through six visual lines, scrolls the seventh and shrinks on delete at %ipx", async width => {
  await page.viewport(width, 900);
  const view = await renderWorkspace();
  expect(view.input.getBoundingClientRect().height).toBe(44);
  await view.draft(Array.from({ length: 6 }, (_, index) => `Line ${index}`).join("\n"));
  expect(Math.abs(view.input.getBoundingClientRect().height - sixLineHeight(view.input))).toBeLessThan(1);
  expect(view.input.scrollHeight - view.input.clientHeight).toBeLessThanOrEqual(1);
  await view.draft("Line\n".repeat(8));
  expect(view.input.scrollHeight).toBeGreaterThan(view.input.clientHeight);
  expect(getComputedStyle(view.input).overflowY).toBe("auto");
  expect(bottomGap(view.list)).toBeLessThanOrEqual(1);
  await view.draft("Short");
  expect(view.input.getBoundingClientRect().height).toBe(44);
  expect(getComputedStyle(view.input).overflowY).toBe("hidden");
  await view.screen.unmount();
});

test("recalculates visual wrapping on width changes and includes an attachment in the space budget", async () => {
  await page.viewport(1440, 900);
  const view = await renderWorkspace("Visual wrapping without newline characters. ".repeat(6));
  const wideHeight = view.input.getBoundingClientRect().height;
  await page.viewport(390, 900);
  await settle();
  expect(view.input.getBoundingClientRect().height).toBeGreaterThan(wideHeight);
  expect(view.input.getBoundingClientRect().height).toBeLessThanOrEqual(sixLineHeight(view.input));
  await page.viewport(390, 420);
  await view.attachment({ id: "attachment", fileName: "Attachment", byteLength: 1024, status: "draft" });
  expect(view.input.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  expect(view.input.getBoundingClientRect().height).toBeLessThan(sixLineHeight(view.input));
  expect(view.list.clientHeight).toBeGreaterThanOrEqual(40);
  expect(document.querySelector("[data-composer-budget='conflict']")).toBeNull();
  expect(view.screen.getByRole("button", { name: "Send message", exact: true }).element().getBoundingClientRect().bottom).toBeLessThanOrEqual(420);
  await view.attachment(null);
  await page.viewport(1440, 900);
  await settle();
  expect(Math.abs(view.input.getBoundingClientRect().height - wideHeight)).toBeLessThan(1);
  await view.screen.unmount();
});

// 内嵌命令面板位于输入卡顶部、排队抽屉下方；展开时保持卡内边界、独立滚动且不改变时间线底部留白。
test.each([[1280, 900], [390, 520]])("keeps the slash menu inside the changing composer and below the queue at %ix%i", async (width, height) => {
  await page.viewport(width, height);
  const safeTop = width < 768 ? 28 : 5;
  document.documentElement.style.setProperty("--pwa-safe-top", `${safeTop}px`);
  const view = await renderWorkspace("Initial draft", true);
  try {
    const { screen, input, list } = view;
    const card = input.closest<HTMLElement>(".pwa-composer-card")!;
    const queue = screen.getByRole("region", { name: "Queued messages" }).element();
    const trigger = screen.getByRole("button", { name: "Pi commands" });
    await finishCssTransitions();
    await settle();
    const spaceBefore = list.style.getPropertyValue("--pwa-chat-footer-space");
    const scrollBefore = list.scrollTop;
    await trigger.click();
    const panel = screen.getByRole("region", { name: "Pi commands" });
    const scroll = panel.element().querySelector<HTMLElement>(".pwa-composer-inline-panel-scroll")!;
    const panelRect = () => panel.element().getBoundingClientRect();
    await expect.poll(() => panelRect().height).toBeGreaterThan(44);
    expect(card.contains(panel.element())).toBe(true);
    expect(panelRect().top).toBeGreaterThanOrEqual(card.getBoundingClientRect().top - 0.5);
    expect(panelRect().bottom).toBeLessThanOrEqual(input.getBoundingClientRect().top + 0.5);
    expect(queue.getBoundingClientRect().top).toBeLessThan(card.getBoundingClientRect().top);
    expect(list.style.getPropertyValue("--pwa-chat-footer-space")).toBe(spaceBefore);
    expect(list.scrollTop).toBe(scrollBefore);
    const longer = "Grow the draft\nWithout closing or covering it\nLast line";
    const cardTopBefore = card.getBoundingClientRect().top;
    await view.draft(longer);
    if (width < 768) await view.attachment(draftAttachment);
    await expect.poll(() => card.getBoundingClientRect().top).toBeLessThan(cardTopBefore);
    await expect.poll(() => queue.getBoundingClientRect().top).toBeGreaterThanOrEqual(safeTop - 0.5);
    expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);
    scroll.scrollTop = scroll.scrollHeight;
    expect(scroll.scrollTop).toBeGreaterThan(0);
    const rect = input.getBoundingClientRect();
    expect(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)).toBe(input);
    expect(input.value).toBe(longer);
    expect(window.scrollY).toBe(0);
    await userEvent.keyboard("{Escape}");
    await expect.element(panel).not.toBeInTheDocument();
    await expect.element(trigger).toHaveFocus();
    await settle();
    await trigger.click();
    await expect.element(panel).toBeVisible();
    const files = card.querySelector<HTMLInputElement>('input[type="file"][multiple]')!;
    const visiblePanelsAtChooser: number[] = [];
    files.addEventListener("click", (event) => {
      event.preventDefault();
      visiblePanelsAtChooser.push(card.querySelector(".pwa-composer-panel-slot")?.getClientRects().length ?? 0);
    }, { once: true });
    await screen.getByRole("button", { name: "Add attachments", exact: true }).click();
    expect(visiblePanelsAtChooser).toEqual([0]);
    expect(card.querySelector(".pwa-composer-panel-slot")).toBeNull();
    expect(window.scrollY).toBe(0);
  } finally {
    document.documentElement.style.removeProperty("--pwa-safe-top");
    await view.screen.unmount();
  }
});

test.each([
  { width: 1280, height: 900, following: true },
  { width: 390, height: 520, following: false },
])("keeps a long timeline still under hints, queue and panels at $width×$height (following=$following)", async ({ width, height, following }) => {
  await page.viewport(width, height);
  const safeTop = following ? 5 : 28;
  document.documentElement.style.setProperty("--pwa-safe-top", `${safeTop}px`);
  if (!following) setTextSize("xlarge");
  const view = await renderWorkspace("Existing draft", true);
  try {
    const { screen, input, list } = view;
    const card = input.closest<HTMLElement>(".pwa-composer-card")!;
    const footer = card.closest<HTMLElement>(".pwa-chat-footer")!;
    const paragraph = screen.getByText(following ? /^Answer 4, paragraph 11:/ : /^Answer 3, paragraph 9:/).element();
    if (!following) {
      list.scrollTop += offset(paragraph, list) - 120;
      list.dispatchEvent(new Event("scroll", { bubbles: true }));
    }
    await finishCssTransitions();
    await settle();
    expect(list.scrollHeight - list.clientHeight).toBeGreaterThan(0);
    expect(view.timeline().followingOutput).toBe(following);
    if (following) expect(bottomGap(list)).toBeLessThanOrEqual(1);
    const checkReading = preserveReading(view, paragraph);
    const restoredFooter = footer.getBoundingClientRect().height;
    const restoredQueueTop = top(queueSurface()!);
    const queueToggle = screen.getByTestId("queued-messages-toggle").element() as HTMLButtonElement;
    const click = (button: HTMLElement) => { flushSync(() => button.click()); };
    const observe = (label: string, done?: () => boolean, extra?: () => void) => sampleComposerMotion(footer, () => {
      checkReading(label);
      const hint = liveHint();
      if (hint) checkHintPlacement(hint, card, safeTop, label);
      extra?.();
    }, done);

    view.setHint(reconnectingHint);
    await observe("show reconnecting");
    expect(liveHint()?.textContent).toContain(reconnectingHint.text);
    const onRetry = vi.fn();
    view.setHint({ text: "Connection interrupted", tone: "neutral", busy: false, transitionKey: "connection-retry", action: { label: "Retry now", onAction: onRetry } });
    await observe("switch to retry");
    await screen.getByRole("button", { name: "Retry now", exact: true }).click();
    expect(onRetry).toHaveBeenCalledTimes(1);

    const expandedHintTop = top(liveHint()!);
    view.setQueueCount(1);
    await observe("remove queued rows");
    expect(top(queueSurface()!)).toBeGreaterThan(restoredQueueTop + 1);
    expect(top(liveHint()!)).toBeGreaterThan(expandedHintTop + 1);
    view.setQueueCount(queuedItems.length);
    await observe("add queued rows");
    expect(Math.abs(top(liveHint()!) - expandedHintTop)).toBeLessThanOrEqual(1);

    const openQueueTop = top(queueSurface()!);
    const queueTops: number[] = [];
    const trackQueue = () => { const queue = queueSurface(); if (queue) queueTops.push(top(queue)); };
    click(queueToggle);
    await observe("collapse queue", () => queueSurface() === null, trackQueue);
    expect(queueToggle.getAttribute("aria-expanded")).toBe("false");
    expect(top(liveHint()!)).toBeGreaterThan(expandedHintTop + 1);
    const closingTop = Math.max(...queueTops);
    expect(queueTops.some(y => y > openQueueTop + 1 && y < closingTop - 1)).toBe(true);

    for (const { trigger, name } of [
      { trigger: "Pi commands", name: "Pi commands" },
      { trigger: /^Model and thinking settings, current/, name: "Model and thinking" },
    ]) {
      const button = screen.getByRole("button", { name: trigger }).element() as HTMLButtonElement;
      const region = screen.getByRole("region", { name, exact: true });
      click(button);
      await observe(`open ${name}`);
      await expect.element(region).toBeVisible();
      const panel = region.element();
      expect(card.contains(panel)).toBe(true);
      click(button);
      await observe(`close ${name}`, () => !panel.isConnected);
    }

    queueTops.length = 0;
    click(queueToggle);
    await observe("expand queue", undefined, trackQueue);
    expect(queueToggle.getAttribute("aria-expanded")).toBe("true");
    expect(queueTops.some(y => y > openQueueTop + 1 && y < closingTop - 1)).toBe(true);
    expect(Math.abs(top(liveHint()!) - expandedHintTop)).toBeLessThanOrEqual(1);
    const retired = liveHint()!;
    view.setHint(null);
    await observe("hide retry", () => !retired.isConnected);
    expect(liveHint()).toBeNull();
    expect(Math.abs(footer.getBoundingClientRect().height - restoredFooter)).toBeLessThanOrEqual(1);
    expect(Math.abs(top(queueSurface()!) - restoredQueueTop)).toBeLessThanOrEqual(1);
  } finally {
    document.documentElement.style.removeProperty("--pwa-safe-top");
    await view.screen.unmount();
  }
});

test("keeps a short conversation and a height-limited draft still through hint updates", async () => {
  await page.viewport(390, 420);
  const safeTop = 28;
  const safeBottom = 34;
  document.documentElement.style.setProperty("--pwa-safe-top", `${safeTop}px`);
  document.documentElement.style.setProperty("--pwa-safe-bottom", `${safeBottom}px`);
  const draft = "Draft line\n".repeat(8);
  const view = await renderWorkspace(draft, false, shortItems);
  try {
    const { screen, input, list } = view;
    const card = input.closest<HTMLElement>(".pwa-composer-card")!;
    const footer = card.closest<HTMLElement>(".pwa-chat-footer")!;
    const paragraph = screen.getByText("One short answer.").element();
    const send = screen.getByRole("button", { name: "Send message", exact: true }).element();
    expect(list.scrollHeight - list.clientHeight).toBeLessThanOrEqual(1);
    const checkShort = preserveReading(view, paragraph);
    view.setHint(reconnectingHint);
    await sampleComposerMotion(footer, () => checkShort("show over short conversation"));
    view.setHint(null);
    await sampleComposerMotion(footer, () => checkShort("hide over short conversation"), () => !footer.querySelector(".pwa-composer-hint-slot"));
    // 附件属于草稿，允许它增大滚动范围；后续提示不能再改变这个范围。
    await view.attachment(draftAttachment);
    input.focus({ preventScroll: true });
    input.setSelectionRange(2, 7);
    await settle();
    expect(view.timeline().followingOutput).toBe(true);
    expect(input.scrollHeight).toBeGreaterThan(input.clientHeight);
    expect(input.getBoundingClientRect().height).toBeLessThan(sixLineHeight(input));
    const checkReading = preserveReading(view, paragraph);
    const restoredFooter = footer.getBoundingClientRect().height;
    const checkDraft = (label: string) => {
      checkReading(label);
      expect(document.activeElement, label).toBe(input);
      expect(input.value, label).toBe(draft);
      expect([input.selectionStart, input.selectionEnd], label).toEqual([2, 7]);
      expect(send.getBoundingClientRect().bottom, label).toBeLessThanOrEqual(window.innerHeight - safeBottom + 1);
    };

    const retryCountdown: OperationHint = {
      text: "Model retry in ", tone: "running", busy: true, transitionKey: "model-retry",
      countdown: { seconds: 10, suffix: "s" }, action: { label: "Cancel retry", onAction: vi.fn() },
    };
    view.setHint(retryCountdown);
    await sampleComposerMotion(footer, () => checkDraft("show countdown"));
    const hint = liveHint()!;
    checkHintPlacement(hint, card, safeTop, "shown countdown");
    const countdownTop = top(hint);
    view.setHint({ ...retryCountdown, countdown: { seconds: 9, suffix: "s" } });
    await sampleComposerMotion(footer, () => {
      checkDraft("tick countdown");
      expect(Math.abs(top(hint) - countdownTop)).toBeLessThanOrEqual(1);
      checkHintPlacement(hint, card, safeTop, "tick countdown");
    });
    expect(liveHint()?.textContent).toContain("9s");
    view.setHint(null);
    await sampleComposerMotion(footer, () => checkDraft("hide countdown"), () => !hint.isConnected);
    expect(liveHint()).toBeNull();
    expect(Math.abs(footer.getBoundingClientRect().height - restoredFooter)).toBeLessThanOrEqual(1);
  } finally {
    document.documentElement.style.removeProperty("--pwa-safe-top");
    document.documentElement.style.removeProperty("--pwa-safe-bottom");
    await view.screen.unmount();
  }
});

test.each([[390, 844, 310], [844, 390, 260], [768, 1024, 440]])("leaves a visual-viewport-only keyboard to the browser at %ix%i", async (width, height, keyboardHeight) => {
  await page.viewport(width, height);
  // 无头 Chromium 的 env(safe-area-inset-bottom) 恒为 0，用根节点变量模拟 Home 指示条安全区。
  document.documentElement.style.setProperty("--pwa-safe-bottom", "34px");
  const viewport = new ViewportMock();
  vi.stubGlobal("visualViewport", viewport);
  const scrollTo = vi.spyOn(window, "scrollTo");
  const view = await renderWorkspace("Draft line\n".repeat(8));
  const composer = document.querySelector<HTMLElement>(".pwa-composer")!;
  try {
    const before = { rect: view.shell.getBoundingClientRect().toJSON(), compact: view.shell.dataset.compactHeight, padding: getComputedStyle(composer).paddingBottom };
    view.input.focus({ preventScroll: true });
    viewport.change({ height: keyboardHeight, offsetTop: 12 });
    viewport.change({ offsetTop: 24 }, "scroll");
    await settle();
    // 原生方案：外壳、密度、安全区与窗口滚动都不因键盘改变，位移由浏览器负责。
    expect(view.shell.getBoundingClientRect().toJSON()).toEqual(before.rect);
    expect(view.shell.dataset.compactHeight).toBe(before.compact);
    expect(getComputedStyle(composer).paddingBottom).toBe(before.padding);
    expect(view.shell.getAttribute("style")).toBeNull();
    expect(document.documentElement.hasAttribute("data-pwa-keyboard")).toBe(false);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(bottomGap(view.list)).toBeLessThanOrEqual(1);
    view.input.blur();
    viewport.change({ height, offsetTop: 0 });
    await settle();
    expect(view.shell.getBoundingClientRect().toJSON()).toEqual(before.rect);
    expect(bottomGap(view.list)).toBeLessThanOrEqual(1);
  } finally {
    document.documentElement.style.removeProperty("--pwa-safe-bottom");
    await view.screen.unmount();
  }
});

test("keeps the mobile Composer clear of the home indicator in a standalone app without a reported safe area", async () => {
  await page.viewport(390, 844);
  const view = await renderWorkspace();
  const composer = document.querySelector<HTMLElement>(".pwa-composer")!;
  const bottom = () => getComputedStyle(composer).paddingBottom;
  // 标签页留白按实际输入能力取 8 或 16；主屏 PWA 不报告底部安全区时，移动布局下限为 24。
  const browserGap = matchMedia("(any-pointer: coarse), (hover: none)").matches ? "8px" : "16px";
  expect(bottom()).toBe(browserGap);
  const standalone = applyStandaloneRules();
  try {
    expect(bottom()).toBe("24px");
    // 系统报告的安全区更大时仍取安全区，不叠加。
    document.documentElement.style.setProperty("--pwa-safe-bottom", "34px");
    expect(bottom()).toBe("34px");
    document.documentElement.style.removeProperty("--pwa-safe-bottom");
    // 桌面布局取悬浮侧栏的四周留白 12，不受移动主屏下限影响。
    await page.viewport(1280, 844);
    await expect.poll(bottom).toBe("12px");
  } finally {
    standalone.remove();
    document.documentElement.style.removeProperty("--pwa-safe-bottom");
    await view.screen.unmount();
  }
});

test("applies short-window density from the real shell size and keeps following output", async () => {
  vi.stubGlobal("visualViewport", undefined);
  await page.viewport(390, 844);
  const view = await renderWorkspace();
  const density = () => [view.shell.dataset.compactHeight ?? null, view.shell.hasAttribute("data-wide-compact")];
  expect(density()).toEqual([null, false]);
  for (const [width, height, expected] of [[390, 500, ["short", false]], [390, 420, ["very-short", false]], [844, 420, ["very-short", true]], [390, 844, [null, false]]] as const) {
    await page.viewport(width, height);
    await settle();
    expect(density(), `${width}x${height}`).toEqual(expected);
    expect(view.shell.getBoundingClientRect().height).toBe(height);
    expect(bottomGap(view.list)).toBeLessThanOrEqual(1);
  }
  await view.screen.unmount();
  expect(density()).toEqual([null, false]);
});

test("keeps a real timeline paragraph anchored through draft and rotation changes", async () => {
  await page.viewport(390, 844);
  const view = await renderWorkspace();
  const paragraph = view.screen.getByText(/^Answer 2, paragraph 3:/).element();
  view.list.scrollTop += offset(paragraph, view.list) - 2;
  view.list.dispatchEvent(new Event("scroll", { bubbles: true }));
  await settle();
  expect(view.timeline().followingOutput).toBe(false);
  const initial = offset(paragraph, view.list);
  view.input.focus({ preventScroll: true });
  await view.draft("Large draft\n".repeat(10));
  expect(Math.abs(offset(paragraph, view.list) - initial)).toBeLessThanOrEqual(1);
  await page.viewport(844, 390);
  await settle();
  expect(Math.abs(offset(paragraph, view.list) - initial)).toBeLessThanOrEqual(1);
  expect(view.timeline().followingOutput).toBe(false);
  await view.screen.unmount();
});

test("floats the Composer over the list: the list keeps its height and its bottom padding follows the footer", async () => {
  await page.viewport(390, 844);
  const view = await renderWorkspace();
  const footer = document.querySelector<HTMLElement>(".pwa-chat-footer")!;
  const sentinel = document.querySelector<HTMLElement>(".pwa-bottom-sentinel")!;
  const listHeight = Math.round(view.list.clientHeight);
  const padding = () => Math.round(parseFloat(getComputedStyle(view.list).paddingBottom));
  const check = (label: string) => {
    // 列表高度不随输入区变化；底部留白 = 尾部留白 88 + 输入区高度；跟随时最新内容停在输入区上沿之上。
    expect(Math.round(view.list.clientHeight), label).toBe(listHeight);
    expect(padding(), label).toBe(88 + Math.round(footer.getBoundingClientRect().height));
    // 自然尾部留白的测量依赖滚动避让与底部留白同值。
    expect(Math.round(parseFloat(getComputedStyle(view.list).scrollPaddingBottom)), label).toBe(padding());
    expect(bottomGap(view.list), label).toBeLessThanOrEqual(1);
    expect(Math.round(sentinel.getBoundingClientRect().bottom), label).toBeLessThanOrEqual(Math.round(footer.getBoundingClientRect().top));
    // 被输入区盖住的留白不能用来容纳内容增长。
    expect(activityFollowSpace(view.list as HTMLDivElement).tailSpace, label).toBe(80);
  };
  check("empty");
  await view.attachment({ id: "attachment", fileName: "Attachment", byteLength: 1024, status: "draft" });
  check("attachment");
  await view.draft("Line\n".repeat(5));
  check("draft");
  await view.attachment(null);
  await view.draft("");
  check("restored");
  await view.screen.unmount();
});

test("keeps the reading position while the floating Composer grows over the list", async () => {
  await page.viewport(390, 844);
  const view = await renderWorkspace();
  const paragraph = view.screen.getByText(/^Answer 3, paragraph 9:/).element();
  view.list.scrollTop += offset(paragraph, view.list) - 120;
  view.list.dispatchEvent(new Event("scroll", { bubbles: true }));
  await settle();
  expect(view.timeline().followingOutput).toBe(false);
  const initial = { offset: Math.round(offset(paragraph, view.list)), top: Math.round(view.list.scrollTop) };
  await view.attachment({ id: "attachment", fileName: "Attachment", byteLength: 1024, status: "draft" });
  await view.draft("Line\n".repeat(5));
  // 回看时输入区增高只盖住列表底部，正在读的内容与滚动位置都不动。
  expect(Math.round(offset(paragraph, view.list))).toBe(initial.offset);
  expect(Math.round(view.list.scrollTop)).toBe(initial.top);
  expect(view.timeline().followingOutput).toBe(false);
  await view.screen.unmount();
});

test("grows and shrinks the attachment row smoothly while following, keeping the latest content above the Composer", async () => {
  await page.viewport(390, 844);
  const view = await renderWorkspace();
  const footer = document.querySelector<HTMLElement>(".pwa-chat-footer")!;
  const sentinel = document.querySelector<HTMLElement>(".pwa-bottom-sentinel")!;
  const footerHeight = () => Math.round(footer.getBoundingClientRect().height);
  const run = async (value: ComposerAttachmentItem | null) => {
    const heights: number[] = [];
    let covered = 0;
    view.setAttachment(value);
    await sampleFrames(() => {
      heights.push(footerHeight());
      // 输入区浮在列表之上：跟随时最新内容每一帧都停在输入区上沿以上。
      if (Math.round(sentinel.getBoundingClientRect().bottom) > Math.round(footer.getBoundingClientRect().top)) covered += 1;
    });
    return { heights, covered };
  };
  const collapsed = footerHeight();
  const grow = await run(draftAttachment);
  const expanded = grow.heights.at(-1)!;
  expect(expanded).toBeGreaterThan(collapsed + 40);
  // 高度经过中间值逐帧增长，而不是一次到位。
  expect(grow.heights.some(height => height > collapsed + 2 && height < expanded - 2)).toBe(true);
  expect(grow.covered).toBe(0);
  expect(bottomGap(view.list)).toBeLessThanOrEqual(1);
  const shrink = await run(null);
  expect(shrink.heights.at(-1)).toBe(collapsed);
  expect(shrink.heights.some(height => height > collapsed + 2 && height < expanded - 2)).toBe(true);
  expect(shrink.covered).toBe(0);
  expect(bottomGap(view.list)).toBeLessThanOrEqual(1);
  expect(view.timeline().followingOutput).toBe(true);
  await view.screen.unmount();
});

test("keeps the reading position on every frame while the attachment row grows over the list", async () => {
  await page.viewport(390, 844);
  const view = await renderWorkspace();
  const paragraph = view.screen.getByText(/^Answer 3, paragraph 9:/).element();
  view.list.scrollTop += offset(paragraph, view.list) - 120;
  view.list.dispatchEvent(new Event("scroll", { bubbles: true }));
  await settle();
  expect(view.timeline().followingOutput).toBe(false);
  const initial = Math.round(offset(paragraph, view.list));
  const moved: number[] = [];
  view.setAttachment(draftAttachment);
  await sampleFrames(() => {
    const current = Math.round(offset(paragraph, view.list));
    if (current !== initial) moved.push(current);
  });
  expect(moved).toEqual([]);
  expect(view.timeline().followingOutput).toBe(false);
  await view.screen.unmount();
});

test("changes the attachment row height at once with reduced motion", async () => {
  await page.viewport(390, 844);
  await cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  const view = await renderWorkspace();
  try {
    const footer = document.querySelector<HTMLElement>(".pwa-chat-footer")!;
    const slot = () => document.querySelector<HTMLElement>(".pwa-attachment-tiles-slot");
    view.setAttachment(draftAttachment);
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    // 减少动态效果只保留透明度淡化，尺寸不过渡。
    expect(getComputedStyle(slot()!).transitionProperty).not.toContain("grid-template-rows");
    const expanded = Math.round(footer.getBoundingClientRect().height);
    await settle();
    expect(Math.round(footer.getBoundingClientRect().height)).toBe(expanded);
    expect(bottomGap(view.list)).toBeLessThanOrEqual(1);
  } finally {
    await cdp().send("Emulation.setEmulatedMedia", { features: [] });
    await view.screen.unmount();
  }
});

test("grows the single-line Composer input with the extra-large text size", async () => {
  setTextSize("xlarge");
  const view = await renderWorkspace();
  const style = getComputedStyle(view.input);
  const minimum = parseFloat(style.lineHeight) + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
  expect(minimum).toBeGreaterThan(44);
  expect(view.input.getBoundingClientRect().height).toBeGreaterThanOrEqual(minimum - 0.5);
  await view.screen.unmount();
});

test("keeps the mobile Composer browser-tab bottom gap on focus for the current input capabilities", async () => {
  // Linux 关闭触控模拟后可能仍报告 hover: none；没有软键盘时，两种输入布局聚焦后都应保持原留白。
  await page.viewport(390, 844);
  const expectedGap = matchMedia("(any-pointer: coarse), (hover: none)").matches ? "8px" : "16px";
  const view = await renderWorkspace();
  const composer = document.querySelector<HTMLElement>(".pwa-composer")!;
  try {
    expect(getComputedStyle(composer).paddingBottom).toBe(expectedGap);
    view.input.focus({ preventScroll: true });
    await finishCssTransitions();
    expect(getComputedStyle(composer).paddingBottom).toBe(expectedGap);
  } finally {
    await view.screen.unmount();
  }
});

// Linux 无头 Chromium 关闭触控模拟后无法恢复 pointer／hover 媒体特性，触控用例放在文件末尾，避免影响其他用例。
test("keeps a fixed small gap in a touch browser tab and docks only in the standalone app while the soft keyboard is open", async () => {
  await page.viewport(390, 844);
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  await expect.poll(() => matchMedia("(any-pointer: coarse)").matches).toBe(true);
  const viewport = new ViewportMock();
  vi.stubGlobal("visualViewport", viewport);
  const view = await renderWorkspace();
  const composer = document.querySelector<HTMLElement>(".pwa-composer")!;
  const bottom = () => getComputedStyle(composer).paddingBottom;
  const seconds = (token: string) => `${parseFloat(getComputedStyle(document.documentElement).getPropertyValue(token)) / 1000}s`;
  const card = composer.querySelector<HTMLElement>(".pwa-composer-card")!;
  const footer = composer.closest<HTMLElement>(".pwa-chat-footer")!;
  const shift = () => getComputedStyle(footer).transform;
  const footerSpace = () => view.list.style.getPropertyValue("--pwa-chat-footer-space");
  const shadow = () => getComputedStyle(card).boxShadow;
  const fullShadow = "rgba(0, 0, 0, 0.12) 0px 1px 2px 0px, rgba(0, 0, 0, 0.08) 0px 6px 20px 0px";
  const dockedShadow = "rgba(0, 0, 0, 0.12) 0px 1px 2px 0px, rgba(0, 0, 0, 0.08) 0px -6px 20px -6px";
  // 浏览器标签页：下方紧接浏览器工具栏，可见区域在卡片下方 8 处结束。留白固定为 8，
  // 投影始终向上散开不被截断；聚焦时两者都不变、不过渡，避免与工具栏伸缩叠加位移。
  expect(bottom()).toBe("8px");
  expect(shadow()).toBe(dockedShadow);
  view.input.focus({ preventScroll: true });
  expect(getComputedStyle(composer).transitionDuration).toBe("0s");
  expect(getComputedStyle(card).transitionProperty).toBe("border-color");
  expect(bottom()).toBe("8px");
  expect(shadow()).toBe(dockedShadow);
  view.input.blur();
  const standalone = applyStandaloneRules();
  try {
    // 主屏 PWA 的留白带过渡，切到 24 也要等过渡结束。
    await finishCssTransitions();
    expect(bottom()).toBe("24px");
    // 主屏 PWA 未聚焦时卡片下方留有 24，保留完整投影。
    expect(shadow()).toBe(fullShadow);
    // 只聚焦、可视高度不变（外接键盘）时不停靠。
    view.input.focus({ preventScroll: true });
    await finishCssTransitions();
    expect(bottom()).toBe("24px");
    expect(shadow()).toBe(fullShadow);
    // 可视高度明显变矮即软键盘弹出；停靠并入系统上推：脚本检测到即标记 open，停靠以 keyboard-dock 进行、CSS 不设延迟，
    // 阴影同一时长；键盘收起或失焦即以 drawer-out 抬起。
    await settle();
    expect(bottomGap(view.list)).toBeLessThanOrEqual(1);
    const followingTop = view.list.scrollTop;
    const restingSpace = footerSpace();
    const restingCardBottom = Math.round(card.getBoundingClientRect().bottom);
    viewport.change({ height: 415 });
    expect(document.documentElement.dataset.softKeyboard).toBe("open");
    expect(getComputedStyle(footer).transitionProperty).toBe("transform");
    expect(getComputedStyle(footer).transitionDuration).toBe(seconds("--pwa-duration-keyboard-dock"));
    expect(getComputedStyle(footer).transitionDelay).toBe("0s");
    expect(getComputedStyle(card).transitionDuration).toBe(`${seconds("--pwa-duration-fade")}, ${seconds("--pwa-duration-keyboard-dock")}`);
    await finishCssTransitions();
    // 停靠以位移把卡片整体下移一个底部留白，贴住可见区底边；留白本身不变。
    expect(bottom()).toBe("24px");
    expect(Math.round(card.getBoundingClientRect().bottom) - restingCardBottom).toBe(24);
    // 卡片底边即可见区域底边，投影改为只向上方和两侧散开，不在底边被截断。
    expect(shadow()).toBe(dockedShadow);
    // 输入区布局高度不变：列表底部留白与滚动位置都不变，跟随最新时消息不随输入区一起下沉。
    await settle();
    expect(footerSpace()).toBe(restingSpace);
    expect(Math.round(view.list.scrollTop)).toBe(Math.round(followingTop));
    expect(bottomGap(view.list)).toBeLessThanOrEqual(1);
    view.input.blur();
    expect(document.documentElement.hasAttribute("data-soft-keyboard")).toBe(false);
    expect(getComputedStyle(footer).transitionDuration).toBe(seconds("--pwa-duration-drawer-out"));
    viewport.change({ height: 844 });
    await finishCssTransitions();
    expect(shift()).toBe("none");
    expect(Math.round(card.getBoundingClientRect().bottom)).toBe(restingCardBottom);
    expect(shadow()).toBe(fullShadow);
    await settle();
    expect(footerSpace()).toBe(restingSpace);
    expect(Math.round(view.list.scrollTop)).toBe(Math.round(followingTop));
    expect(bottomGap(view.list)).toBeLessThanOrEqual(1);
    // 桌面布局不受影响，仍为悬浮侧栏的四周留白 12。
    await page.viewport(1280, 844);
    view.input.focus({ preventScroll: true });
    await expect.poll(bottom).toBe("12px");
    view.input.blur();
  } finally {
    standalone.remove();
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await view.screen.unmount();
  }
});
