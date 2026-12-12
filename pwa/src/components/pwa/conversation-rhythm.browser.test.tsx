import { createRef, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { afterEach, expect, test } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import { setLanguagePreference } from "@/lib/i18n";
import type { TimelineEvent } from "@/lib/pi-deck/protocol-v2/schema";
import type { TimelineViewItem } from "@/lib/pwa/timeline-runtime";
import { timelineActionHeight } from "@/test/browser/button-height";
import { renderPwa } from "@/test/browser/render";
import { finishCssTransitions } from "@/test/browser/motion";
import { MessageList } from "./message-list";
import { CompactionNoticeRow, CompactionStatus } from "./conversation-timeline";

const scope = { session_id: "rhythm", leaf_id: "leaf", timestamp: 1 };
const record = (event: TimelineEvent): TimelineViewItem => ({ kind: "event", event });
const reply = (id: string, text: string, group = "turn"): TimelineViewItem => record({ ...scope,
  event_id: id, group_id: group, kind: "assistant", status: "complete", blocks: [{ type: "text", text }],
});
const tool = (id: string, group = "turn"): TimelineViewItem => record({ ...scope, event_id: id, group_id: group,
  kind: "tool", tool_call_id: id, tool: "read", args: { path: `${id}.ts` }, status: "complete", truncated: false, result: "done",
});
const end = (group = "turn"): TimelineViewItem => record({ ...scope,
  event_id: `end-${group}`, group_id: group, kind: "run_end", status: "complete",
});
const rect = (element: Element) => element.getBoundingClientRect();
const close = (actual: number, expected: number) => expect(Math.abs(actual - expected)).toBeLessThanOrEqual(0.1);

async function fixture(items: TimelineViewItem[]) {
  return renderPwa(<main className="pwa-main" style={{ width: "100vw", height: "100vh" }}>
    <MessageList items={items} isLive={false} hasEarlier={false} listRef={createRef()} bottomSentinelRef={createRef()} onScroll={() => {}} />
  </main>);
}
async function pointer(touch: boolean, size = "standard") {
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: touch, maxTouchPoints: 1 });
  await page.viewport(touch ? 390 : 1280, 900);
  document.documentElement.dataset.pwaTextSize = size;
  setLanguagePreference("en");
  expect(matchMedia("(any-pointer: coarse)").matches).toBe(touch);
}
function metrics() {
  // 从真实正文样式和单行几何取基准，不用待测的 timeline 变量自比。
  const body = document.createElement("article");
  body.className = "pwa-message assistant";
  body.textContent = "A single body line.";
  document.querySelector(".pwa-root")!.append(body);
  const slot = parseFloat(getComputedStyle(body).lineHeight);
  close(rect(body).height, slot);
  body.remove();
  return { action: timelineActionHeight(), slot };
}
function assertHit(element: Element) {
  const box = rect(element);
  const centerX = box.left + box.width / 2;
  const centerY = box.top + box.height / 2;
  // 圆角／圆形按钮的包围盒角落不属于热区；四边中点仍覆盖相邻热区争用的边缘。
  for (const [x, y] of [[centerX, box.top + 1], [centerX, box.bottom - 1], [box.left + 1, centerY], [box.right - 1, centerY], [centerX, centerY]]) {
    const actual = document.elementFromPoint(x!, y!);
    expect(element.contains(actual), `${element.tagName}.${element.className} hit at ${x}, ${y}: ${actual?.tagName}.${actual?.className}`).toBe(true);
  }
}
function assertReplyLink(link: HTMLAnchorElement) {
  const box = rect(link);
  const row = link.closest(".pwa-message.assistant")!;
  const centerX = box.left + box.width / 2;
  const centerY = box.top + box.height / 2;
  // 字符侧承可能让包围盒边缘命中相邻标点，链接按文字内部取点。
  for (const x of [box.left + box.width / 4, centerX, box.right - box.width / 4]) expect(link.contains(document.elementFromPoint(x, centerY))).toBe(true);
  // 行内字框的上下字体留白可能命中 p，但必须仍属于正文，不能被工具或复制热区接管。
  for (const y of [box.top + 1, box.bottom - 1]) expect(row.contains(document.elementFromPoint(centerX, y))).toBe(true);
}

afterEach(async () => {
  document.getSelection()?.removeAllRanges();
  delete document.documentElement.dataset.pwaTextSize;
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
  await cdp().send("Emulation.setEmulatedMedia", { features: [] });
  await cdp().send("Emulation.clearDeviceMetricsOverride");
  await page.viewport(1280, 900);
  setLanguagePreference("system");
});

const cases = [false, true].flatMap(touch => ["standard", "large", "xlarge"].map(size => ({ touch, size })));

test.each(cases)("compact visual rows keep real targets and selectable reply links ($size, touch=$touch)", async ({ touch, size }) => {
  await pointer(touch, size);
  const screen = await fixture([
    reply("before", "Before [first link](#first).\n\nAnother [edge link](#first-edge)."), tool("upper"),
    reply("middle", "After [second link](#second).\n\nAnother [edge link](#second-edge)."), tool("lower"), end(),
  ]);
  try {
    const heads = [...document.querySelectorAll<HTMLButtonElement>("button.pwa-process-head")];
    expect(heads).toHaveLength(2);
    const [upper, lower] = heads;
    const [before, middle] = document.querySelectorAll<HTMLElement>(".pwa-message.assistant");
    const meta = document.querySelector<HTMLElement>(".pwa-turn-meta")!;
    const copy = meta.querySelector<HTMLButtonElement>(".pwa-turn-copy")!;
    const { action, slot } = metrics();
    close(rect(upper!).height, slot);
    close(parseFloat(getComputedStyle(upper!).lineHeight), slot);
    close(parseFloat(getComputedStyle(before!).lineHeight), slot);
    close(rect(lower!).height, slot);
    close(rect(copy).width, action);
    close(rect(copy).height, action);
    close(rect(copy).top + action / 2, rect(meta).top + slot / 2);
    const time = meta.querySelector("time")!;
    close(rect(copy).left + action / 2, rect(time).right + 6 + slot / 2);
    expect(rect(copy).left).toBeGreaterThan(rect(time).right);
    close(parseFloat(getComputedStyle(copy, "::before").width), action - 8);
    close(rect(meta).height, slot);
    close(rect(upper!.parentElement!).height, slot);
    expect(slot).toBeLessThan(44);
    close(rect(upper!.parentElement!).top - rect(before!).bottom, 8);
    close(rect(middle!).top - rect(upper!.parentElement!).bottom, 8);
    close(rect(lower!.parentElement!).top - rect(middle!).bottom, 8);

    // 复制入口和前组组头不能共享同一块透明命中区，包含边缘舍入安全余量。
    expect(rect(copy).top - rect(lower!).bottom).toBeGreaterThanOrEqual(1.9);
    for (const head of heads) assertHit(head);
    assertHit(copy);
    for (const link of document.querySelectorAll<HTMLAnchorElement>(".pwa-message.assistant a")) assertReplyLink(link);
    const paragraph = middle!.querySelector("p")!;
    const selection = document.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    selection.removeAllRanges();
    selection.addRange(range);
    expect(selection.toString()).toBe("After second link.");
    selection.removeAllRanges();

    await userEvent.keyboard("{Tab}");
    upper!.focus();
    expect(upper!.matches(":focus-visible")).toBe(true);
    const focus = getComputedStyle(upper!, "::after");
    expect([focus.outlineStyle, focus.outlineWidth]).toEqual(["solid", "2px"]);
    await userEvent.click(upper!);
    await expect.poll(() => upper!.parentElement!.querySelector(".pwa-process-details[data-open]")).not.toBeNull();
    await finishCssTransitions();
    const firstDetail = upper!.parentElement!.querySelector<HTMLButtonElement>(".pwa-process-entry .pwa-tool-action")!;
    close(rect(firstDetail).height, action);
    expect(rect(firstDetail).top - rect(upper!).bottom).toBeGreaterThanOrEqual(1.8);
    assertHit(upper!);
    assertHit(firstDetail);
    for (const link of document.querySelectorAll<HTMLAnchorElement>(".pwa-message.assistant a")) assertReplyLink(link);
    await userEvent.click(upper!);
    await expect.poll(() => upper!.parentElement!.querySelector(".pwa-process-details")).toBeNull();
    close(rect(upper!.parentElement!).height, slot);
  } finally { await screen.unmount(); }
});

test.each([false, true])("long terminal metadata wraps from its first line while compaction keeps 44px (touch=%s)", async touch => {
  await pointer(touch);
  const screen = await fixture([reply("terminal", "A real single body line."), record({ ...scope, event_id: "error-end", group_id: "turn", kind: "run_end", status: "error" })]);
  try {
    const body = document.querySelector(".pwa-message.assistant")!;
    const lineHeight = parseFloat(getComputedStyle(body).lineHeight);
    close(rect(body).height, lineHeight);
    const meta = document.querySelector<HTMLElement>(".pwa-turn-meta")!;
    meta.style.width = "100px";
    const text = meta.firstElementChild!;
    const copy = meta.querySelector(".pwa-turn-copy")!;
    const time = meta.querySelector("time")!;
    expect(rect(text).height).toBeGreaterThan(lineHeight * 1.9);
    close(rect(meta).height, rect(text).height);
    const action = timelineActionHeight();
    close(rect(copy).top + action / 2, rect(meta).top + lineHeight / 2);
    close(rect(copy).height, action);
    close(rect(copy).width, action);
    expect(rect(copy).left).toBeGreaterThan(rect(text).right);
    // 极窄终态可借用阅读列右侧留白，但整个按钮必须留在滚动容器内。
    const list = meta.closest(".pwa-message-list")!;
    expect(rect(copy).right).toBeLessThanOrEqual(rect(list).right);
    expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
    expect(rect(time).top).toBeLessThan(rect(meta).top + lineHeight / 2);
    expect(rect(time).bottom).toBeLessThanOrEqual(rect(meta).top + lineHeight);
    expect(getComputedStyle(copy).borderRadius).toBe("50%");
    expect(getComputedStyle(copy, "::before").borderRadius).toBe("50%");
    assertHit(copy);
    const x = rect(copy).left + rect(copy).width / 2;
    for (const y of [rect(copy).top - 1, rect(copy).bottom + 1]) expect(copy.contains(document.elementFromPoint(x, y))).toBe(false);
  } finally { await screen.unmount(); }
  const protectedRows = await renderPwa(<><CompactionStatus /><CompactionNoticeRow notice={{ id: "compact", sessionId: "rhythm", afterSeq: 0, kind: "failed" }} /></>);
  try {
    for (const row of document.querySelectorAll(".pwa-compaction-status, .pwa-compaction-notice")) close(rect(row).height, 44);
  } finally { await protectedRows.unmount(); }
});

test.each([0.8, 1, 1.25, 2])("desktop zoom-equivalent viewport and pixel ratio retain layout and targets (scale=%s)", async scale => {
  await pointer(false);
  const width = Math.round(1280 / scale);
  const height = Math.round(900 / scale);
  // page.viewport 控制测试 iframe，CDP 再同步 DPR；不是只做不影响布局的视觉捏合缩放。
  await page.viewport(width, height);
  await cdp().send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile: false });
  expect(innerWidth).toBe(width);
  expect(devicePixelRatio).toBeCloseTo(scale, 2);
  const screen = await fixture([reply("zoom", "A readable paragraph with [a link](#zoom).\n\nAnother paragraph before the tools."), tool("zoom-tool"), end()]);
  try {
    const list = document.querySelector<HTMLElement>(".pwa-message-list")!;
    const head = list.querySelector<HTMLButtonElement>("button.pwa-process-head")!;
    const copy = list.querySelector<HTMLButtonElement>(".pwa-turn-copy")!;
    expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
    const { slot, action } = metrics();
    close(rect(head).height, slot);
    close(rect(copy).height, action);
    assertHit(head);
    assertHit(copy);
    assertReplyLink(list.querySelector("a")!);
  } finally { await screen.unmount(); }
});

test.each([false, true].flatMap(touch => [false, true].map(reduce => ({ touch, reduce }))))(
  "Working hands off to time without moving reply or visual slot (touch=$touch, reduce=$reduce)", async ({ touch, reduce }) => {
    await pointer(touch);
    await cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: reduce ? "reduce" : "no-preference" }] });
    let finish!: () => void;
    function Harness() {
      const [running, setRunning] = useState(true);
      const listRef = useRef<HTMLDivElement>(null);
      const bottomRef = useRef<HTMLDivElement>(null);
      finish = () => flushSync(() => setRunning(false));
      return <main className="pwa-main" style={{ width: "100vw", height: "100vh" }}>
        <MessageList items={[reply("live", "The reply stays in place.\n\nThe final paragraph."), ...(running ? [] : [end()])]}
          running={running} immediateWorking={running} hasEarlier={false} listRef={listRef} bottomSentinelRef={bottomRef} onScroll={() => {}} />
      </main>;
    }
    const screen = await renderPwa(<Harness />);
    try {
      const body = document.querySelector<HTMLElement>(".pwa-message.assistant")!;
      const working = document.querySelector<HTMLElement>(".pwa-turn-activity")!;
      await expect.poll(() => getComputedStyle(working.querySelector(".pwa-turn-activity-working")!).opacity).toBe("1");
      const before = { body: rect(body), slot: rect(working) };
      finish();
      const meta = document.querySelector<HTMLElement>(".pwa-turn-meta")!;
      const { slot } = metrics();
      const retiring = () => meta.querySelector<HTMLElement>(".pwa-activity-retiring[inert][aria-hidden='true']");
      expect(retiring()?.textContent).toBe("Working…");
      close(rect(meta).height, slot);
      close(rect(meta).height, before.slot.height);
      for (let frame = 0; frame < 24; frame += 1) {
        close(rect(body).top, before.body.top);
        close(rect(body).bottom, before.body.bottom);
        close(rect(meta).top, before.slot.top);
        close(rect(meta).top - rect(body).bottom, 8);
        if (retiring()) close(rect(retiring()!).top, before.slot.top);
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      }
      await expect.poll(retiring).toBeNull();
      assertHit(meta.querySelector(".pwa-turn-copy")!);
    } finally { await screen.unmount(); }
  },
);

test.each([false, true])("neighboring group heads keep separate targets before a copy-free completion (touch=%s)", async touch => {
  await pointer(touch);
  const screen = await fixture([tool("first", "first-turn"), tool("second", "second-turn"), end("second-turn")]);
  try {
    const [first, second] = document.querySelectorAll<HTMLButtonElement>("button.pwa-process-head");
    const meta = document.querySelector<HTMLElement>(".pwa-turn-meta")!;
    const { slot } = metrics();
    close(rect(first!).height, slot);
    close(rect(second!).height, slot);
    close(rect(meta).height, slot);
    expect(meta.querySelector(".pwa-turn-copy")).toBeNull();
    expect(rect(second!).top - rect(first!).bottom).toBeGreaterThanOrEqual(1.9);
    assertHit(first!);
    assertHit(second!);
    close(rect(second!.parentElement!).top - rect(first!.parentElement!).bottom, 6);
  } finally { await screen.unmount(); }
});
