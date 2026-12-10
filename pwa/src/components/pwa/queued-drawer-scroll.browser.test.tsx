import { afterEach, expect, test } from "vitest";
import { page } from "vitest/browser";
import { finishCssTransitions } from "@/test/browser/motion";
import { HANDOFF_SCOPE, renderHandoffHarness, type HandoffHarness } from "@/test/browser/timeline-handoff";
import type { ServerFrame } from "@/lib/pi-deck/protocol-v2/frames";
import type { TimelineEvent } from "@/lib/pi-deck/protocol-v2/schema";

const paragraphs = (prefix: string, count: number) => Array.from({ length: count }, (_, index) =>
  `${prefix} ${index}: Text keeps its position while the composer drawer changes.`,
).join("\n\n");
const history = (long: boolean): TimelineEvent => ({
  event_id: "old-reply", event_seq: 1, session_id: HANDOFF_SCOPE.sessionId, leaf_id: HANDOFF_SCOPE.leafId,
  group_id: "old-turn", timestamp: 1, kind: "assistant", status: "complete",
  blocks: [{ type: "text", text: long ? paragraphs("Old", 30) : "Short reply" }],
});
const partial = (delta: string): ServerFrame => ({
  protocol_version: 2, type: "timeline_partial", session_id: HANDOFF_SCOPE.sessionId, leaf_id: HANDOFF_SCOPE.leafId,
  group_id: "new-turn", partial_id: "reply:assistant:0", kind: "assistant", status: "delta", delta,
});
const queue = (count: number, revision: string): ServerFrame => ({
  protocol_version: 2, type: "queued_message_state", session_id: HANDOFF_SCOPE.sessionId, leaf_id: HANDOFF_SCOPE.leafId,
  snapshot_id: `queue-${revision}`, chunk_index: 0, final: true,
  items: Array.from({ length: count }, (_, index) => ({ id: `q-${index}`, text: `Queued item ${index + 1}`,
    // 他人队列的快照移除只改变抽屉；本端消息的缺席会另行生成「投递未知」正文。
    sender_ref: "peer-owner", editable: true, insertable: true, created_at: index + 1 })),
});

const gap = ({ list }: HandoffHarness) => list.scrollHeight - list.clientHeight - list.scrollTop;
const geometry = (h: HandoffHarness) => ({
  clientHeight: h.list.clientHeight, scrollHeight: h.list.scrollHeight, scrollTop: h.list.scrollTop,
  footerHeight: h.footer.getBoundingClientRect().height, footerSpace: h.list.style.getPropertyValue("--pwa-chat-footer-space"),
  following: h.timeline().followingNow(),
});

async function assertQueueOnlyChanges(h: HandoffHarness) {
  const before = geometry(h);
  const baseline = JSON.stringify(before);
  let change: ReturnType<typeof geometry> | undefined;
  const measure = () => {
    const next = geometry(h);
    if (JSON.stringify(next) !== baseline) change ??= next;
  };
  let frame = 0;
  const tick = () => { measure(); frame = requestAnimationFrame(tick); };
  const resized: number[] = [];
  const observer = new ResizeObserver(entries => resized.push(...entries.map(entry => entry.target.getBoundingClientRect().height)));
  observer.observe(h.footer);
  await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  resized.length = 0;
  frame = requestAnimationFrame(tick);
  const trigger = h.screen.getByTestId("queued-messages-toggle");
  const drawer = h.screen.getByRole("region", { name: "Queued messages" });
  try {
    await expect.element(trigger).not.toBeInTheDocument();
    h.receive(queue(1, "first"));
    measure();
    await expect.element(trigger).toHaveAttribute("aria-expanded", "false");
    await trigger.click();
    await expect.element(drawer.getByText("Queued item 1")).toBeVisible();
    await finishCssTransitions();
    h.receive(queue(8, "many"));
    measure();
    await expect.element(trigger).toHaveAccessibleName("8 queued messages");
    await finishCssTransitions();
    const overlay = drawer.element();
    const list = overlay.querySelector<HTMLElement>(".pwa-queued-message-list")!;
    await expect.poll(() => list.getBoundingClientRect().height).toBeGreaterThan(88);
    expect(overlay.getBoundingClientRect().top).toBeGreaterThanOrEqual(h.header.getBoundingClientRect().bottom);
    expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
    list.scrollTop = list.scrollHeight;
    expect(list.scrollTop).toBeGreaterThan(0);
    await trigger.click();
    await expect.element(drawer).not.toBeInTheDocument();
    await finishCssTransitions();
    await trigger.click();
    await expect.element(drawer).toBeVisible();
    await finishCssTransitions();
    const button = trigger.element();
    h.receive(queue(0, "clear"));
    measure();
    expect(button).toHaveAttribute("inert");
    expect(h.screen.getByRole("button", { name: "8 queued messages" }).query()).toBeNull();
    h.receive(queue(1, "new"));
    measure();
    await expect.element(trigger).toHaveAttribute("aria-expanded", "false");
    await expect.element(drawer).not.toBeInTheDocument();
    await finishCssTransitions();
    measure();
    expect(change ?? before).toEqual(before);
    expect(resized).toEqual([]);
  } finally {
    observer.disconnect();
    cancelAnimationFrame(frame);
  }
}

afterEach(async () => { await page.viewport(1280, 900); });

test.each([[1280, 800], [390, 360]])("queue-only changes never create overflow in a short session at %ix%i", async (width, height) => {
  const h = await renderHandoffHarness({ width, height, initialEvents: [history(false)], running: false });
  try {
    expect(h.list.scrollHeight).toBe(h.list.clientHeight);
    await assertQueueOnlyChanges(h);
  } finally { await h.screen.unmount(); }
});

test.each([1280, 390].flatMap(width => [true, false].map(follow => ({ width, follow }))))(
  "queue preserves long-session coordinates while follow=$follow at $width, but streaming still updates", async ({ width, follow }) => {
    const h = await renderHandoffHarness({ width, initialEvents: [history(true)] });
    try {
      await expect.poll(() => gap(h)).toBeLessThanOrEqual(1);
      if (!follow) {
        h.list.scrollTop = Math.floor(h.list.scrollTop / 2);
        await expect.poll(() => h.timeline().followingNow()).toBe(false);
      }
      await assertQueueOnlyChanges(h);
      const trigger = h.screen.getByTestId("queued-messages-toggle");
      await trigger.click();
      const before = geometry(h);
      h.receive(partial(paragraphs("New live reply", 15)));
      await expect.poll(() => h.list.scrollHeight).toBeGreaterThan(before.scrollHeight);
      if (follow) {
        await expect.poll(() => h.list.scrollTop).toBeGreaterThan(before.scrollTop);
      } else {
        await expect.poll(() => h.timeline().unreadOutput).toBeGreaterThan(0);
        expect(h.list.scrollTop).toBe(before.scrollTop);
      }
      expect(h.timeline().followingNow()).toBe(follow);
      await expect.element(trigger).toHaveAttribute("aria-expanded", "true");
    } finally { await h.screen.unmount(); }
  },
);
