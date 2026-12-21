import type { SlotSummary } from "@pi-deck/protocol/control";
import { readFileSync } from "node:fs";
import { expect, test, type Page } from "playwright/test";
import {
  composer, desktopNavigation, firstMessageInput, inner, observeWire, pairPage, prepareContext,
  reply, selectSession, sessionRows, startLiveSession, startWorld, type Wire,
} from "./fixture";

const FIRST = "重启前已完成的消息";
const HELD = "fixture-hold 重启时在途的消息";
const QUEUED = "另一位 Owner 在旧运行代排队的消息";
const DRAFT = "切走后保留的新会话草稿";
const NEXT = "重启后由用户新发送的消息";

type NativeEntry = { type: string; message?: { role: string; content: string | { type: string; text?: string }[] } };

function nativeMessages(path: string) {
  return readFileSync(path, "utf8").trimEnd().split("\n").map((line): NativeEntry => JSON.parse(line))
    .filter((entry) => entry.type === "message");
}

function nativeUserTexts(messages: NativeEntry[]) {
  return messages.flatMap(({ message }) => {
    if (message?.role !== "user") return [];
    return [typeof message.content === "string" ? message.content
      : message.content.filter((part) => part.type === "text").map((part) => part.text).join("")];
  });
}

const payloads = (frames: Wire[], type: string) => frames.map(inner).filter((frame) => frame?.type === type);
const messagesSent = (frames: Wire[]) => payloads(frames, "user_message").map((frame) => frame?.text);
const selected = (page: Page) => desktopNavigation(page).locator('.pwa-chat-session-select[aria-current="true"]');
const message = (page: Page, text: string) => page.locator(".pwa-message-list").getByText(text, { exact: true });

async function send(page: Page, text: string) {
  await composer(page).fill(text);
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
}

test("真实 Host 正常重启：原会话自动换代，旧在途任务与队列不重发，两位 Owner 保持各自页面", async ({ browser }) => {
  const world = await startWorld();
  const contexts = await Promise.all([browser.newContext({ serviceWorkers: "block" }), browser.newContext({ serviceWorkers: "block" })]);
  try {
    await world.cli("project", "add", world.project);
    const oldHost = await world.host();
    await world.online();
    await Promise.all(contexts.map((context) => prepareContext(context, world)));
    const [page, peer] = await Promise.all(contexts.map((context) => context.newPage()));
    const [wire, other] = await Promise.all([observeWire(page, world), observeWire(peer, world)]);
    await pairPage(page, world, wire);
    await pairPage(peer, world, other);
    expect(await world.cli("owners")).toHaveLength(2);

    await startLiveSession(page, wire, FIRST);
    const [original]: SlotSummary[] = await world.cli("ps");
    expect(original).toMatchObject({ runtime_instance_id: expect.any(String) });
    const identity = { slot_id: original.slot_id, session_id: original.session_id };
    const onlineRow = (tab: Page) => sessionRows(desktopNavigation(tab), "online");
    await expect(onlineRow(peer)).toHaveCount(1);
    await selectSession(onlineRow(peer));
    await expect(message(peer, FIRST)).toBeVisible();
    await expect(selected(peer)).toHaveCount(1);

    await send(page, HELD);
    await expect.poll(() => typeof world.inputs[1]?.release).toBe("function");
    const held = world.inputs[1];
    expect(held.text).toContain(HELD);
    await send(peer, QUEUED);
    const queuedMessages = () => payloads(other.sent, "user_message");
    await expect.poll(queuedMessages).toEqual([expect.objectContaining({ text: QUEUED, client_request_id: expect.any(String) })]);
    const [queued] = queuedMessages();
    await expect.poll(() => payloads(other.received, "queued_message_state").at(-1)?.items).toEqual([
      expect.objectContaining({ id: expect.any(String), client_request_id: queued?.client_request_id, text: QUEUED, editable: true }),
    ]);
    await desktopNavigation(peer).getByTestId("chat-new").click();
    await firstMessageInput(peer).fill(DRAFT);
    await expect(selected(peer)).toHaveCount(0);
    const peerWireOffset = other.sent.length;

    const [stored] = world.state().slots;
    const path: string = stored.sessionPath;
    expect(nativeUserTexts(nativeMessages(path))).toEqual([FIRST, HELD]);
    const originalOperations = world.state().operations;
    const [start] = payloads(wire.sent, "start_slot");
    expect(originalOperations).toEqual([expect.objectContaining({
      operation: "start_slot", requestId: start?.request_id, slotId: identity.slot_id, status: "started",
    })]);
    expect(world.inputs).toHaveLength(2);
    expect(held.outputClosed).toBe(false);
    expect(await oldHost.stop()).toEqual([0, null]);
    await expect.poll(() => held.outputClosed).toBe(true);
    expect(await world.cli("ps")).toEqual([expect.objectContaining({ ...identity, state: "stopped" })]);
    const stoppedMessages = nativeMessages(path);
    for (const tabWire of [wire, other]) {
      await expect.poll(() => tabWire.received.some((frame) => frame.type === "device_offline" && frame.device_id === world.device)).toBe(true);
    }

    // 同一临时数据目录、Relay 和模型服务，只重启前台 Host；不点恢复或刷新页面。
    const afterStop = wire.received.length;
    await world.host();
    await world.online();
    await expect.poll(() => world.cli("ps")).toEqual([expect.objectContaining({ ...identity, state: "ready" })]);
    const [resumed]: SlotSummary[] = await world.cli("ps");
    expect(resumed.runtime_instance_id).toEqual(expect.any(String));
    expect(resumed.runtime_instance_id).not.toBe(original.runtime_instance_id);
    const route = { device_id: world.device, target: { kind: "session", endpoint_id: identity.slot_id, runtime_instance_id: resumed.runtime_instance_id } };
    await expect.poll(() => wire.received.slice(afterStop).find((frame) => inner(frame)?.type === "session_ready")).toMatchObject(route);
    expect(payloads(wire.received.slice(afterStop), "session_ready")[0]).toMatchObject({ session_id: identity.session_id });
    await expect(onlineRow(page).locator('.pwa-chat-session-select')).toHaveAttribute("aria-current", "true");
    await expect(message(page, FIRST)).toHaveCount(1);
    await expect(message(page, HELD)).toHaveCount(1);
    await expect(reply(page)).toHaveCount(1);
    await expect(onlineRow(peer)).toHaveCount(1);
    await expect(firstMessageInput(peer)).toHaveValue(DRAFT);
    await expect(selected(peer)).toHaveCount(0);
    expect(payloads(other.sent.slice(peerWireOffset), "session_hello")).toHaveLength(0);
    expect(world.inputs).toHaveLength(2);
    expect(nativeMessages(path)).toEqual(stoppedMessages);

    await send(page, NEXT);
    await expect(reply(page)).toHaveCount(2);
    const nextSend = wire.sent.find((frame) => {
      const body = inner(frame);
      return body?.type === "user_message" && body.text === NEXT;
    });
    expect(nextSend).toMatchObject(route);
    await expect.poll(() => payloads(wire.received.slice(afterStop), "user_message_status")).toContainEqual(expect.objectContaining({
      in_reply_to: inner(nextSend!)?.id, status: "committed",
    }));
    expect(messagesSent(wire.sent)).toEqual([FIRST, HELD, NEXT]);
    expect(messagesSent(other.sent)).toEqual([QUEUED]);
    expect(payloads(wire.sent, "start_slot")).toEqual([start]);
    expect(payloads(other.sent, "start_slot")).toHaveLength(0);
    expect(payloads([...wire.sent, ...other.sent], "resume_slot")).toHaveLength(0);
    expect(world.inputs).toHaveLength(3);
    expect(world.inputs[0].text).toContain(FIRST);
    expect(world.inputs[2].text).toContain(NEXT);
    expect(world.state().slots[0].sessionPath).toBe(path);
    expect(world.state().operations).toEqual(originalOperations);
    expect(nativeUserTexts(nativeMessages(path))).toEqual([FIRST, HELD, NEXT]);
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
    await world.cleanup();
  }
});
