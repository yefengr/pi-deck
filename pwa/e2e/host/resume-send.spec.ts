import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SlotSummary } from "@pi-air/protocol/control";
import { expect, type Locator, type Page, type TestInfo } from "playwright/test";
import {
  composer, desktopNavigation, inner, observeWire, pairPage, prepareContext, reply, resourceFrame,
  selectSession, sendMessage, sessionRows, startLiveSession, startWorld, stopFixtureSlot, test as base,
  type Wire, type World,
} from "./fixture";

const TITLE_A = "会话甲的原始消息";
const TITLE_B = "会话乙的原始消息";
const FILE_NAME = "w37-outgoing.txt";
const FILE_BYTES = Buffer.from("这份原件只能投递到会话甲。\n");
const READER_FILE = "w37-reading.md";
const READER_LINK = "甲的独立阅读文件";

const timeline = (page: Page) => page.locator(".pwa-message-list");
const userRow = (page: Page, text: string) => timeline(page).locator(".pwa-user-row")
  .filter({ has: page.getByText(text, { exact: true }) });
const heading = (page: Page, name: string) => page.getByRole("heading", { level: 1, name, exact: true });

type FrameGate = { type: "resume_slot" | "upload" | "read" | "user_message"; sessionId: string };

// 在真实 Relay 前暂存一帧；实际放行时才记入发送日志，不拦截其他会话。
function createFrameGate() {
  let match: FrameGate | undefined;
  let held: { send: () => void; at: number } | undefined;
  return {
    deliverOutbound(route: Wire, send: () => void) {
      const payload = match && (resourceFrame(route) ?? inner(route));
      if (!match || payload?.type !== match.type || payload.session_id !== match.sessionId) return send();
      match = undefined;
      held = { at: performance.now(), send };
    },
    arm(next: FrameGate) {
      if (match || held) throw new Error("W37 gate already armed");
      match = next;
    },
    wait: () => expect.poll(() => !!held).toBe(true),
    finish(forward = true) {
      if (!held) throw new Error("W37 frame did not reach its gate");
      const frame = held;
      held = undefined;
      const duration = performance.now() - frame.at;
      if (forward) frame.send();
      return duration;
    },
  };
}

function recordWire(wire: { sent: Wire[]; received: Wire[] }) {
  const entries: { direction: "sent" | "received"; route: Wire; frame: Record<string, unknown>; at: number }[] = [];
  // 与其他 Host E2E 一样，在 fixture 的同一个收发回调中记录跨方向顺序。
  for (const direction of ["sent", "received"] as const) {
    const originalPush = wire[direction].push.bind(wire[direction]);
    wire[direction].push = (...routes) => {
      const at = performance.now();
      for (const route of routes) entries.push({ direction, route, frame: inner(route) ?? route, at });
      return originalPush(...routes);
    };
  }
  return entries;
}
type Entry = ReturnType<typeof recordWire>[number];

async function measureBubble(page: Page, text: string) {
  return sendMessage(page).evaluateHandle((button, body) => {
    let click: number | undefined;
    let bubble: number | undefined;
    const observer = new MutationObserver(() => {
      if (Array.from(document.querySelectorAll(".pwa-message-list .pwa-user-row article"))
        .some(row => row.textContent?.includes(body))) {
        bubble = performance.now();
        observer.disconnect();
      }
    });
    button.addEventListener("click", () => {
      click = performance.now();
      observer.observe(document.body, { childList: true, characterData: true, subtree: true });
    }, { once: true, capture: true });
    return () => {
      observer.disconnect();
      return click !== undefined && bubble !== undefined ? bubble - click : null;
    };
  }, text);
}

async function addDraftFile(page: Page) {
  await page.locator("input[type=file][multiple]").setInputFiles({ name: FILE_NAME, mimeType: "text/plain", buffer: FILE_BYTES });
  await expect(page.getByRole("group", { name: FILE_NAME, exact: true })).toBeVisible();
}

async function waitSelected(page: Page, row: Locator, title: string) {
  await expect(row.locator(".pwa-chat-session-select")).toHaveAttribute("aria-current", "true");
  await expect(heading(page, title)).toBeVisible();
}

async function startTwoSessions(page: Page, world: World) {
  const gate = createFrameGate();
  const wire = await observeWire(page, world, gate);
  const wireLog = recordWire(wire);
  await pairPage(page, world, wire);
  const nav = desktopNavigation(page);
  const row = (title: string, status: "online" | "stopped" = "online") => sessionRows(nav, status)
    .filter({ has: page.getByRole("button", { name: title, exact: true }) });
  const slots = (): Promise<SlotSummary[]> => world.cli("ps");
  await startLiveSession(page, wire, TITLE_A);
  const [a] = await slots();
  await nav.getByTestId("chat-new").click();
  await startLiveSession(page, wire, TITLE_B);
  const b = (await slots()).find(slot => slot.slot_id !== a.slot_id)!;
  await expect(row(TITLE_A)).toHaveCount(1);
  await waitSelected(page, row(TITLE_B), TITLE_B);
  return { page, world, wire, wireLog, gate, row, a, b };
}

type Air = Awaited<ReturnType<typeof startTwoSessions>>;
const test = base.extend<{ air: Air }>({
  air: async ({ browser }, run, testInfo) => {
    const world = await startWorld({ modelReply: ({ messages }) => JSON.stringify(messages.at(-1)?.content ?? "").includes(TITLE_A)
      ? `local fixture\n\n[${READER_LINK}](${READER_FILE})` : "local fixture" });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block",
      reducedMotion: "no-preference", recordVideo: process.env.W37_VIDEO ? { dir: testInfo.outputPath("motion"), size: { width: 1440, height: 900 } } : undefined });
    try {
      writeFileSync(join(world.project, READER_FILE), "# 独立文件\n\n这次传输不属于已发送的消息。\n");
      await world.cli("project", "add", world.project);
      await world.host(); await world.online(); await prepareContext(context, world);
      await run(await startTwoSessions(await context.newPage(), world));
    } finally {
      await context.close();
      await world.cleanup();
    }
  },
});

function sentMessages(entries: Entry[], text: string) {
  return entries.filter(({ direction, frame }) => direction === "sent" && frame.type === "user_message" && frame.text === text);
}

function committedMessage(entries: Entry[], message: Entry) {
  return entries.find(({ direction, frame }) => direction === "received" && frame.type === "user_message_status"
    && frame.session_id === message.frame.session_id && frame.in_reply_to === message.frame.id
    && frame.client_request_id === message.frame.client_request_id && frame.status === "committed");
}

async function expectBackgroundDelivery(air: Air, entries: () => Entry[], text: string) {
  await expect.poll(() => sentMessages(entries(), text).length).toBe(1);
  const [message] = sentMessages(entries(), text);
  expect(message.frame).toMatchObject({ session_id: air.a.session_id, text });
  expect(message.route.target).toMatchObject({ kind: "session", endpoint_id: air.a.slot_id });
  const committed = () => committedMessage(entries(), message);
  await expect.poll(() => committed()?.frame.group_id).toEqual(expect.any(String));
  await expect.poll(() => entries().some(({ direction, frame }) => {
    if (direction !== "received" || frame.type !== "timeline_event" || frame.session_id !== air.a.session_id) return false;
    const event = frame.event as { kind: string; group_id: string };
    return event.kind === "run_end" && event.group_id === committed()?.frame.group_id;
  })).toBe(true);
  const modelInputs = air.world.inputs.filter(input => input.text.includes(text));
  expect(modelInputs).toHaveLength(1);
  await waitSelected(air.page, air.row(TITLE_B), TITLE_B);
  await expect(userRow(air.page, text)).toHaveCount(0);
  return modelInputs[0].text;
}

function assertAttachment(entries: Entry[], slot: SlotSummary, text: string) {
  const uploads = entries.filter(({ direction, frame }) => direction === "sent" && frame.type === "attachment_begin");
  const file = { file_name: FILE_NAME, mime_type: "text/plain", byte_length: FILE_BYTES.byteLength,
    sha256: createHash("sha256").update(FILE_BYTES).digest("hex") };
  expect(uploads.map(entry => entry.frame)).toEqual([expect.objectContaining({ ...file, session_id: slot.session_id })]);
  const [upload] = uploads;
  const chunks = entries.filter(({ direction, frame }) => direction === "sent" && frame.type === "upload");
  expect(chunks.map(entry => entry.frame)).toEqual([expect.objectContaining({ session_id: slot.session_id,
    upload_id: upload.frame.upload_id, upload_scope: upload.frame.upload_scope, offset: 0, length: FILE_BYTES.length, bytes: FILE_BYTES })]);
  const finishes = entries.filter(({ direction, frame }) => direction === "sent" && frame.type === "attachment_finish");
  expect(finishes.map(entry => entry.frame)).toEqual([expect.objectContaining({ upload_id: upload.frame.upload_id,
    upload_scope: upload.frame.upload_scope, session_id: slot.session_id })]);
  const complete = entries.filter(({ direction, frame }) => direction === "received" && frame.type === "attachment_state"
    && frame.status === "complete" && frame.upload_id === upload.frame.upload_id);
  expect(complete.map(entry => entry.frame)).toEqual([expect.objectContaining({ session_id: slot.session_id,
    in_reply_to: finishes[0].frame.id, target_channel_id: upload.frame.channel_id,
    upload_scope: upload.frame.upload_scope, attachment: expect.objectContaining(file) })]);
  const [message] = sentMessages(entries, text);
  expect(message.frame).toMatchObject({ session_id: slot.session_id, channel_id: upload.frame.channel_id,
    attachment_ids: [(complete[0].frame.attachment as { attachment_id: string }).attachment_id] });
  expect(entries.filter(({ direction, frame }) => direction === "sent"
    && ["attachment_cancel", "attachment_discard"].includes(String(frame.type)))).toHaveLength(0);
}

async function attachTimings(testInfo: TestInfo, entries: Entry[], slot: SlotSummary, text: string,
  clickToBubbleDomMs: number | null, heldType: FrameGate["type"], heldMs: number) {
  const sent = (type: string, filter: (entry: Entry) => boolean = () => true) => entries.find(entry =>
    entry.direction === "sent" && entry.frame.type === type && filter(entry));
  const received = (type: string, filter: (entry: Entry) => boolean) => entries.find(entry =>
    entry.direction === "received" && entry.frame.type === type && filter(entry));
  const forSlot = (entry: Entry) => entry.route.target?.endpoint_id === slot.slot_id;
  const forSession = ({ frame }: Entry) => frame.session_id === slot.session_id;
  const resume = sent("resume_slot", forSession);
  const resumed = received("resume_slot_result", ({ frame }) => resume !== undefined && frame.in_reply_to === resume.frame.request_id);
  const runtime = (resumed?.frame.result as { slot: SlotSummary } | undefined)?.slot.runtime_instance_id;
  const endpoint = runtime ? entries.find(({ direction, route }) => {
    if (direction !== "received") return false;
    const endpoints = route.type === "endpoint_upserted" ? [route.endpoint] : route.type === "device_state" && Array.isArray(route.endpoints) ? route.endpoints : [];
    return (endpoints as { endpoint_id: string; runtime_instance_id: string }[])
      .some(item => item.endpoint_id === slot.slot_id && item.runtime_instance_id === runtime);
  }) : undefined;
  const hello = sent("session_hello", forSlot);
  const ready = received("session_ready", entry => forSession(entry) && entry.frame.in_reply_to === hello?.frame.id);
  const sync = sent("session_sync", entry => forSession(entry) && entry.frame.channel_id === ready?.frame.target_channel_id);
  const synced = received("session_history_chunk", ({ frame }) => frame.final_chunk === true && frame.in_reply_to === sync?.frame.id);
  const begin = sent("attachment_begin", forSession);
  const complete = received("attachment_state", ({ frame }) => frame.status === "complete" && frame.upload_id === begin?.frame.upload_id);
  const [message] = sentMessages(entries, text);
  const committed = message ? committedMessage(entries, message) : undefined;
  const output = entries.find(({ direction, frame, at }) => {
    if (!message || direction !== "received" || frame.session_id !== slot.session_id || at < message.at) return false;
    if (frame.type === "timeline_partial") return frame.kind === "assistant" && frame.group_id === committed?.frame.group_id
      && (frame.delta || frame.blocks);
    if (frame.type !== "timeline_event") return false;
    const event = frame.event as { kind: string; group_id: string };
    return event.kind === "assistant" && event.group_id === committed?.frame.group_id;
  });
  const ms = (from?: Entry, to?: Entry) => from && to ? Math.round((to.at - from.at) * 10) / 10 : null;
  // DOM 和 wire 分别使用各自的单调时钟；null 表示该阶段没有在测量窗口内出现。
  const path = testInfo.outputPath("w37-send-timings.json");
  writeFileSync(path, JSON.stringify({
    clickToBubbleDomMs, wire: {
      resumeRoundTripMs: ms(resume, resumed), resumeRequestToEndpointMs: ms(resume, endpoint),
      endpointToHelloMs: ms(endpoint, hello), helloToReadyMs: ms(hello, ready), syncRequestToFinalChunkMs: ms(sync, synced),
      uploadBeginToCompleteMs: ms(begin, complete), messageToCommitMs: ms(message, committed),
      messageToFirstOutputMs: ms(message, output),
    }, testGate: { heldType, heldMs },
  }, null, 2));
  await testInfo.attach("w37-send-timings", { contentType: "application/json", path });
}

for (const withFile of [false, true]) {
  test(`W37 真实 Host：停机会话${withFile ? "带附件" : "发文字"}，立即切走仍在原会话投递一次`, async ({ air }, testInfo) => {
    const { page, world, wireLog, gate, row, a, b } = air;
    await stopFixtureSlot(world, a);
    const stopped = row(TITLE_A, "stopped");
    await selectSession(stopped);
    await waitSelected(page, stopped, TITLE_A);
    await expect(reply(page)).toHaveCount(1);
    const text = withFile ? "恢复后在甲发送附件" : "恢复后在甲发送纯文字";
    await composer(page).fill(text);
    if (withFile) await addDraftFile(page);
    const bubble = await measureBubble(page, text);
    const offset = wireLog.length;
    const entries = () => wireLog.slice(offset);
    gate.arm({ type: "resume_slot", sessionId: a.session_id });
    await sendMessage(page).click();
    await gate.wait();
    await expect(userRow(page, text)).toBeVisible();
    if (withFile) await expect(userRow(page, text).getByRole("group", { name: FILE_NAME, exact: true })).toBeVisible();
    await expect(timeline(page).locator(".pwa-turn-activity[data-working]")).toContainText("Working…");
    await expect(composer(page)).toHaveValue("");
    await selectSession(row(TITLE_B));
    await waitSelected(page, row(TITLE_B), TITLE_B);
    expect(entries().filter(({ frame }) => frame.type === "resume_slot_result")).toHaveLength(0);
    expect(sentMessages(entries(), text)).toHaveLength(0);

    const sentB = "乙在甲尚未恢复时独立发送";
    await composer(page).fill(sentB);
    await sendMessage(page).click();
    await expect.poll(() => sentMessages(entries(), sentB).map(({ frame }) => frame.session_id)).toEqual([b.session_id]);
    const draftB = "保留乙的新草稿";
    await composer(page).fill(draftB);
    const heldMs = gate.finish();
    const receivedText = await expectBackgroundDelivery(air, entries, text);
    await expect(composer(page)).toHaveValue(draftB);
    await expect(composer(page)).toBeFocused();
    await expect(userRow(page, sentB)).toBeVisible();
    expect(world.inputs.filter(input => input.text.includes(sentB))).toHaveLength(1);

    const clickToBubble = await bubble.evaluate(read => read());
    await bubble.dispose();
    expect(clickToBubble).not.toBeNull();
    const beforeReturn = entries();
    await attachTimings(testInfo, beforeReturn, a, text, clickToBubble, "resume_slot", heldMs);
    await selectSession(row(TITLE_A));
    await waitSelected(page, row(TITLE_A), TITLE_A);
    await expect(userRow(page, text)).toHaveCount(1);
    await expect(userRow(page, text)).not.toHaveClass(/pwa-pending/);
    await expect(reply(page)).toHaveCount(2);
    await expect(timeline(page)).not.toContainText(sentB);
    await expect(composer(page)).toHaveValue("");
    expect(sentMessages(entries(), text)).toHaveLength(1);
    expect(world.inputs.filter(input => input.text.includes(text))).toHaveLength(1);
    expect(entries().filter(({ direction, frame }) => direction === "sent" && frame.type === "resume_slot").map(({ frame }) => frame))
      .toEqual([expect.objectContaining({ slot_id: a.slot_id, session_id: a.session_id })]);
    const resumed: SlotSummary = (await world.cli("ps")).find((slot: SlotSummary) => slot.slot_id === a.slot_id);
    expect(resumed).toMatchObject({ session_id: a.session_id });
    expect(resumed.runtime_instance_id).not.toBe(a.runtime_instance_id);
    expect(sentMessages(entries(), text)[0].route.target).toMatchObject({ runtime_instance_id: resumed.runtime_instance_id });
    if (withFile) {
      await expect(userRow(page, text).locator(".pwa-attachment-card")).toContainText(FILE_NAME);
      expect(receivedText).toContain(FILE_NAME);
      assertAttachment(entries(), a, text);
    } else {
      expect(sentMessages(entries(), text)[0].frame.attachment_ids).toBeUndefined();
      expect(entries().some(({ frame }) => frame.type === "attachment_begin")).toBe(false);
    }
  });
}

for (const width of [1440, 390]) {
  test(`W37 原页恢复贯穿握手、上传与正式接管，不重建气泡或打断下一条输入（${width}px）`, async ({ air }) => {
    const { page, world, row, a, gate, wireLog } = air;
    await stopFixtureSlot(world, a);
    const stopped = row(TITLE_A, "stopped");
    await selectSession(stopped);
    await waitSelected(page, stopped, TITLE_A);
    await expect(reply(page)).toHaveCount(1);
    await page.setViewportSize({ width, height: 844 });
    const text = "恢复后在原页等待投递";
    const next = "下一条独立草稿";
    await composer(page).fill(text);
    if (width === 390) await addDraftFile(page);
    const offset = wireLog.length;
    gate.arm({ type: "user_message", sessionId: a.session_id });
    const probe = await page.evaluateHandle(({ text, title }) => {
      const issues = new Set<string>();
      let bubble: Element | undefined;
      let frames = 0;
      let preparing = true;
      const sample = () => {
        const rows = Array.from(document.querySelectorAll(".pwa-message-list .pwa-user-row article"))
          .filter(node => node.textContent?.includes(text));
        bubble ??= rows[0];
        if (bubble) {
          frames++;
          if (rows.length !== 1 || rows[0] !== bubble) issues.add("bubble changed");
          if (!document.querySelector(".pwa-message-list")?.textContent?.includes("local fixture")) issues.add("history missing");
          if (!document.querySelector("h1")?.textContent?.includes(title)) issues.add("title changed");
          if (innerWidth === 1440) {
            const rows = document.querySelectorAll('.pwa-desktop-navigation [data-testid="chat-session-row"]');
            if (rows.length !== 2 || !Array.from(rows).some(row => row.querySelector('[aria-current="true"]')?.textContent?.includes(title))) {
              issues.add(`sidebar changed: ${Array.from(rows, row => `${row.getAttribute("data-liveness")}:${row.hasAttribute("data-current")}:${row.textContent}`).join(", ")}`);
            }
          }
          if (!document.querySelector("textarea.pwa-composer-input:enabled:not([readonly])")) issues.add("composer unavailable");
          if (preparing && !document.querySelector(".pwa-turn-activity[data-working]")) issues.add("working missing");
        }
        raf = requestAnimationFrame(sample);
      };
      let raf = requestAnimationFrame(sample);
      return { release() { preparing = false; }, stop() { cancelAnimationFrame(raf); return { frames, issues: [...issues] }; } };
    }, { text, title: TITLE_A });
    await sendMessage(page).click();
    await expect(userRow(page, text)).toBeVisible();
    await composer(page).fill(next);
    await gate.wait();
    const retainedFocus = await composer(page).evaluate(input => input === document.activeElement);
    await probe.evaluate(p => p.release());
    gate.finish();
    await expect(reply(page)).toHaveCount(2);
    await expect(userRow(page, text)).not.toHaveClass(/pwa-pending/);
    await expect(composer(page)).toHaveValue(next);
    const sample = await probe.evaluate(p => p.stop());
    await probe.dispose();
    expect(sample.frames).toBeGreaterThan(1);
    expect(sample.issues).toEqual([]);
    expect(retainedFocus).toBe(true);
    await expect(composer(page)).toBeFocused();
    expect(sentMessages(wireLog.slice(offset), text)).toHaveLength(1);
  });
}

test('W47 后台上传短断线：只恢复原逻辑通道，投递一次且不改前台草稿', async ({ air }) => {
  const { page, wire, wireLog, gate, row, a } = air;
  await selectSession(row(TITLE_A));
  await waitSelected(page, row(TITLE_A), TITLE_A);
  await expect(page.getByRole('button', { name: '添加附件', exact: true })).toBeEnabled();
  const text = '断线后只恢复甲的原批次';
  await composer(page).fill(text);
  await addDraftFile(page);
  const index = wireLog.length;
  const entries = () => wireLog.slice(index);
  gate.arm({ type: 'upload', sessionId: a.session_id });
  await sendMessage(page).click();
  await gate.wait();
  await selectSession(row(TITLE_B));
  await waitSelected(page, row(TITLE_B), TITLE_B);
  await composer(page).fill('乙的新稿');
  gate.finish(false);
  wire.disconnect();
  await expect.poll(() => sentMessages(entries(), text).length, { timeout: 35_000 }).toBe(1);
  expect(await expectBackgroundDelivery(air, entries, text)).toContain(FILE_NAME);
  const check = entries().filter(({ direction, frame }) => direction === 'sent' && frame.session_id === a.session_id && frame.type === 'attachment_status_request');
  expect(check.length).toBeGreaterThanOrEqual(2);
  expect(new Set(check.map(({ frame }) => JSON.stringify([frame.channel_id, frame.upload_scope, frame.upload_id]))).size).toBe(1);
  await expect(composer(page)).toHaveValue('乙的新稿');
  assertAttachment(entries(), a, text);
});

test("W47 真实 Host：在线附件上传和独立阅读器均不阻止切会话", async ({ air }, testInfo) => {
  const { page, wire, wireLog, gate, row, a } = air;
  await selectSession(row(TITLE_A));
  await waitSelected(page, row(TITLE_A), TITLE_A);
  await expect(page.getByRole("button", { name: "添加附件", exact: true })).toBeEnabled();
  const text = "甲在线发送原件后立即切走";
  await composer(page).fill(text);
  await addDraftFile(page);
  const bubble = await measureBubble(page, text);
  const offset = wireLog.length;
  const entries = () => wireLog.slice(offset);
  gate.arm({ type: "upload", sessionId: a.session_id });
  await sendMessage(page).click();
  await gate.wait();
  expect(entries().some(({ frame }) => frame.type === "attachment_state" && frame.status === "receiving")).toBe(true);
  expect(sentMessages(entries(), text)).toHaveLength(0);
  const clickToBubble = await bubble.evaluate(read => read());
  await bubble.dispose();
  await selectSession(row(TITLE_B));
  await waitSelected(page, row(TITLE_B), TITLE_B);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const heldMs = gate.finish();
  expect(await expectBackgroundDelivery(air, entries, text)).toContain(FILE_NAME);
  await attachTimings(testInfo, entries(), a, text, clickToBubble, "upload", heldMs);
  await selectSession(row(TITLE_A));
  await expect(userRow(page, text).locator(".pwa-attachment-card")).toContainText(FILE_NAME);
  await expect(reply(page)).toHaveCount(2);
  expect(sentMessages(entries(), text)).toHaveLength(1);
  assertAttachment(entries(), a, text);

  // 切走时只关闭阅读器，已经发起的全文读取继续在原会话完成。
  gate.arm({ type: "read", sessionId: a.session_id });
  await timeline(page).getByRole("button", { name: READER_LINK, exact: true }).click();
  await gate.wait();
  const reader = page.locator(".pwa-file-reader");
  await expect(reader.getByRole("status")).toHaveText("正在获取…");
  const opened = wire.received.map(resourceFrame).find(frame => frame?.type === "file_opened");
  expect(opened).toMatchObject({ session_id: a.session_id, file_name: READER_FILE });
  await selectSession(row(TITLE_B));
  const confirmation = page.getByRole("dialog", { name: "取消文件获取？", exact: true });
  await waitSelected(page, row(TITLE_B), TITLE_B);
  await expect(confirmation).toHaveCount(0);
  await expect(reader).toHaveCount(0);
  expect(wire.sent.map(resourceFrame).filter(frame => frame?.type === 'file_close')).toHaveLength(0);
  gate.finish();
  await expect.poll(() => wire.sent.map(resourceFrame).filter(frame => frame?.type === "file_close"))
    .toEqual([expect.objectContaining({ session_id: a.session_id, transfer_id: opened?.transfer_id })]);
  expect(wire.sent.map(resourceFrame).filter(frame => frame?.type === 'read' && frame.transfer_id === opened?.transfer_id))
    .toEqual([expect.objectContaining({ session_id: a.session_id, offset: 0, length: opened?.byte_length })]);
  await expect(reader).toHaveCount(0);
  await waitSelected(page, row(TITLE_B), TITLE_B);
});
