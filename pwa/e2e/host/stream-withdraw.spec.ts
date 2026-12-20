import { expect, test } from "playwright/test";
import { composer, inner, observeWire, pairPage, prepareContext, startLiveSession, startWorld } from "./fixture";

const RETAINED = "高速流式撤回：保留的第一轮";
const WITHDRAWN = "fixture-stream-withdraw 撤回正在生成的消息";
const BODY_PREFIX = "高速流式正文";
const ROUTE_ACK_DELAY_MS = 25;
// 弹窗内观察超过未合并队列容量的小增量；合并后帧数会降低，按实际正文分片计数。
const DIALOG_DELTAS = 150;

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

test("窄屏高速流式输出中确认撤回：慢确认不触发冲突，继续流式直到真实中断", async ({ page, context }) => {
  const world = await startWorld();
  try {
    await world.cli("project", "add", world.project);
    const relayAcks = await world.delayHostRouteAcks(ROUTE_ACK_DELAY_MS);
    await world.host(relayAcks.port);
    await world.online();
    await prepareContext(context, world);
    const wire = await observeWire(page, world);
    await pairPage(page, world, wire);
    await startLiveSession(page, wire, RETAINED);
    await expect(page.locator(".pwa-chat-footer[data-own-send]")).toHaveCount(0);
    await expect(composer(page)).toBeEditable();
    await expect(composer(page)).toHaveValue("");

    // 只计真实流式发送到撤回回填，隔离 Host 启动、配对和清理沿用整套 E2E 的超时。
    await test.step("发送、持续流式、确认中断并回填", async () => {
      const from = { sent: wire.sent.length, received: wire.received.length };
      const sent = () => wire.sent.slice(from.sent).map(inner);
      const received = () => wire.received.slice(from.received).map(inner);
      const hellos = () => sent().filter(frame => frame?.type === "session_hello");
      const resets = () => received().filter(frame => frame?.type === "reset");
      const requests = () => sent().filter(frame => frame?.type === "session_message_withdraw");
      const input = () => world.inputs.find((entry: { text: string }) => entry.text.includes(WITHDRAWN));
      await composer(page).fill(WITHDRAWN);
      await expect(composer(page)).toHaveValue(WITHDRAWN, { timeout: 3500 });
      const send = page.getByRole("button", { name: "发送消息", exact: true });
      await expect(send).toBeEnabled({ timeout: 3500 });
      await send.click();
      const submitted = () => sent().find(frame => frame?.type === "user_message" && frame.text === WITHDRAWN);
      const committed = () => received().find(frame => frame?.type === "user_message_status"
        && frame.status === "committed" && frame.client_request_id === submitted()?.client_request_id);
      await expect.poll(() => committed()?.group_id, { timeout: 3500 }).toBeTruthy();
      const { group_id, message_id } = committed()!;

      const body = page.locator(".pwa-message-list").getByText(new RegExp(`^${BODY_PREFIX} `));
      await expect(body).toBeVisible({ timeout: 3500 });
      const row = page.locator(".pwa-user-row").filter({ has: page.getByText(WITHDRAWN, { exact: true }) });
      const trigger = row.getByRole("button", { name: "撤回编辑", exact: true });
      // 正文会把入口推离视口。先主动上滚退出末尾跟随，否则自动定位可能一直等到生成结束。
      await expect(trigger).toBeVisible();
      await expect(trigger).not.toBeInViewport({ timeout: 3500 });
      await page.locator(".pwa-message-list").evaluate(list => {
        list.dispatchEvent(new WheelEvent("wheel", { deltaY: -list.scrollHeight }));
        list.scrollTop = 0;
      });
      await expect(trigger).toBeInViewport({ timeout: 3500 });
      await trigger.click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      expect(input()?.outputClosed).toBe(false);

      const deltas = () => received().filter(frame => frame?.type === "timeline_partial"
        && frame.group_id === group_id && frame.status === "delta" && typeof frame.delta === "string");
      const bodySequence = () => deltas().filter(frame => frame?.kind !== "thinking").map(frame => frame!.delta).join("")
        .match(/\d+ /g)?.map(Number) ?? [];
      const initial = { textLength: (await body.textContent())!.length, deltas: bodySequence().length, acks: relayAcks.delayed };
      await expect.poll(() => ({ advanced: bodySequence().length - initial.deltas >= DIALOG_DELTAS,
        resets: resets().map(frame => frame?.reason), hellos: hellos().length }), { timeout: 3500 })
        .toEqual({ advanced: true, resets: [], hellos: 0 });
      await expect.poll(async () => (await body.textContent())!.length).toBeGreaterThan(initial.textLength);
      expect(deltas().some(frame => frame?.kind === "thinking")).toBe(true);
      expect(bodySequence().every((sequence, index) => sequence === index)).toBe(true);
      expect(relayAcks.delayed).toBeGreaterThan(initial.acks);
      expect(resets()).toHaveLength(0);
      expect(hellos()).toHaveLength(0);
      expect(requests()).toHaveLength(0);
      expect(input()?.outputClosed).toBe(false);
      await expect(dialog).toBeVisible();
      await expect(page.locator(".pwa-composer-stop")).toBeVisible();

      await dialog.getByRole("button", { name: "撤回编辑", exact: true }).click();
      await expect.poll(() => requests().length, { timeout: 3500 }).toBe(1);
      const request = requests()[0]!;
      expect(request.message_id).toBe(message_id);
      const milestones = () => received().flatMap(frame => {
        if (frame?.type === "action_ok" && frame.action === "session_message_withdraw" && frame.in_reply_to === request.id) {
          return [frame.phase];
        }
        if (frame?.type === "timeline_event") {
          const event = frame.event as { kind?: string; group_id?: unknown; status?: string };
          if (event.kind === "run_end" && event.group_id === group_id) return [event.status];
        }
        if (frame?.type === "reset") return [frame.reason];
        return [];
      });
      await expect.poll(milestones, { timeout: 3500 }).toEqual(["accepted", "interrupted", "completed", "branch_changed"]);
      await expect.poll(() => input()?.outputClosed).toBe(true);
      await expect(dialog).not.toBeVisible();
      await expect(row).toHaveCount(0);
      await expect(body).toHaveCount(0);
      await expect(page.locator(".pwa-message-list").getByText(RETAINED, { exact: true })).toBeVisible();
      await expect(composer(page)).toBeEditable();
      await expect(composer(page)).toHaveValue(WITHDRAWN);
      await expect(composer(page)).toBeFocused();
      expect(milestones()).toEqual(["accepted", "interrupted", "completed", "branch_changed"]);
      expect(hellos()).toHaveLength(1);
      expect(requests()).toHaveLength(1);
      expect(world.inputs).toHaveLength(2);
    }, { timeout: 20_000 });
  } finally {
    await page.close();
    await world.cleanup();
  }
});
