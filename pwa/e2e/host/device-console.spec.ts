import { expect } from "playwright/test";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  composer, desktopNavigation, finishPairing, firstMessageInput, firstMessageSend, inner, observeWire, pairPage,
  prepareContext, reply, seedReadOnlyHistory, selectSession, sendMessage, sessionRows, startLiveSession, startWorld, stopFixtureSlot, submitFirstMessage,
  test, type Wire,
} from "./fixture";

const LOST_DRAFT = "真实本机正式消息";

test("真实生产 PWA：零 Worker 配对、启动丢回包重连只查询、正式会话、双标签、按需恢复、撤销", async ({ browser }, testInfo) => {
  const world = await startWorld();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
  try {
    const project = await world.cli("project", "add", world.project);
    await world.host(); await world.online();
    await prepareContext(context, world);
    const page = await context.newPage();
    const errors: string[] = []; page.on("pageerror", (error) => errors.push(error.message));
    const wire = await observeWire(page, world, { loseFirstStartResult: true });
    await pairPage(page, world, wire);
    expect((await world.cli("ps"))).toHaveLength(0);
    expect(wire.sent.filter((frame) => inner(frame)?.type === "session_hello")).toHaveLength(0);
    const nav = desktopNavigation(page);
    const online = sessionRows(nav, "online");
    const sent = (type: string) => wire.sent.map(inner).filter((frame) => frame?.type === type);
    const received = (type: string) => wire.received.map(inner).filter((frame) => frame?.type === type);
    await expect(page.getByTestId("chat-target-project")).toContainText(project.name);
    await expect(page.getByRole("button", { name: "Pi 命令", exact: true })).toBeEnabled();
    await expect(page.getByRole("button", { name: /^模型与思考设置.*Synthetic 1/ })).toBeEnabled();
    await submitFirstMessage(page, LOST_DRAFT, true);
    await expect.poll(async () => (await world.cli("status")).active_workers).toBe(1);
    await expect.poll(() => received("start_slot_result").some((frame) => frame?.status === "ok")).toBe(true);
    const starts = sent("start_slot");
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ control_version: 3, project_id: project.project_id });
    await expect(nav.getByText(/待确认操作/)).toHaveCount(0);
    // 启动请求带完整工作树预算；用真实重连触发查账，不在 E2E 中等待整个启动预算。
    wire.disconnect();
    await expect.poll(() => sent("get_operation_result").length).toBe(1);
    await expect.poll(() => received("get_operation_result_result").map((frame) => ({ status: frame?.status, error: frame?.error, requestId: frame?.in_reply_to })))
      .toContainEqual(expect.objectContaining({ status: "ok", requestId: sent("get_operation_result")[0]?.request_id }));
    await expect(nav.getByText(/待确认操作/)).toHaveCount(0);
    await expect(online).toHaveCount(1);
    const pendingRow = page.locator(".pwa-message-list .pwa-user-row").filter({ has: page.getByText(LOST_DRAFT, { exact: true }) });
    await expect(pendingRow.getByRole("article").getByText(LOST_DRAFT, { exact: true })).toBeVisible();
    await expect(pendingRow.getByRole("status").getByText("启动结果尚未确认", { exact: true })).toBeVisible();
    expect(sent("get_operation_result")).toEqual([expect.objectContaining({ control_version: 3, target_request_id: starts[0]?.request_id })]);
    expect(sent("start_slot")).toHaveLength(1);
    expect(sent("session_hello")).toHaveLength(0);
    expect(sent("user_message")).toHaveLength(0);
    expect(world.inputs).toHaveLength(0);

    const first = (await world.cli("ps"))[0];
    await selectSession(online);
    await expect.poll(() => received("session_ready").some((frame) => frame?.session_id === first.session_id)).toBe(true);
    await expect(composer(page)).toBeEnabled();
    expect(sent("user_message")).toHaveLength(0);
    await composer(page).fill(LOST_DRAFT);
    await page.locator(".pwa-composer-send").click();
    await expect.poll(() => received("user_message_status").some((frame) => frame?.status === "committed" &&
      frame.in_reply_to === sent("user_message")[0]?.id)).toBe(true);
    await expect(reply(page)).toBeVisible();
    expect(sent("user_message")).toEqual([expect.objectContaining({ text: LOST_DRAFT })]);
    expect(world.inputs).toHaveLength(1);
    expect(world.inputs[0].text).toContain(LOST_DRAFT);

    // 普通切换只修改当前会话，不把本次选择写入 Pi 原生默认。
    await page.locator(".pwa-composer-model").click();
    await page.getByRole("button", { name: /切换模型/ }).click();
    await page.getByRole("button", { name: /synthetic-2/ }).click();
    await expect.poll(() => received('action_ok').find(f => f?.action === 'model_set')).toMatchObject({
      model: { provider: 'fixture', id: 'synthetic-2' }, available_thinking_levels: ['off'],
    });
    expect(JSON.parse(readFileSync(join(world.agentDir, 'settings.json'), 'utf8')).defaultModel).toBe('synthetic-1');
    await page.keyboard.press('Escape');
    await expect.poll(() => wire.received.some((frame) => inner(frame)?.type === "session_status")).toBe(true);
    await expect.poll(() => wire.received.some((frame) => inner(frame)?.type === "attachment_capabilities")).toBe(true);
    await nav.getByTestId("chat-new").click();
    await expect(page.getByTestId("chat-first-input")).toBeVisible();
    const helloCount = sent("session_hello").length;
    const second = await context.newPage(); const secondWire = await observeWire(second, world);
    await second.goto(`${world.baseURL}/app`);
    const secondNav = desktopNavigation(second);
    const secondOnline = sessionRows(secondNav, "online");
    await expect(secondOnline).toHaveCount(1);
    // 启动结果未确认留下的是独立首发草稿，不是 A 的会话草稿。
    await secondNav.getByTestId("chat-new").click();
    await expect(firstMessageInput(second)).toHaveValue(LOST_DRAFT);
    const freshDraft = "另一端预留的首发草稿";
    await firstMessageInput(second).fill(freshDraft);
    await Promise.all([nav, secondNav].map((navigation) => navigation.getByTestId("chat-refresh").click()));
    await expect(online).toHaveCount(1);
    await expect(secondOnline).toHaveCount(1);
    const channels = (frames: typeof wire.sent) => new Set(frames.map(inner).filter((value) => value?.type === "list_projects").map((value) => value!.channel_id));
    const a = channels(wire.sent); const b = channels(secondWire.sent);
    expect(a.size).toBeGreaterThan(0);
    expect(b.size).toBeGreaterThan(0);
    expect([...a].some((channel) => b.has(channel))).toBe(false);
    expect(sent("session_hello")).toHaveLength(helloCount);

    const runEnds = () => received("timeline_event").filter((frame) => (frame?.event as { kind?: string })?.kind === "run_end");
    await expect.poll(() => runEnds().length).toBeGreaterThan(0);
    await stopFixtureSlot(world, first);
    const stopped = sessionRows(nav, "stopped");
    expect((await world.cli("status")).active_workers).toBe(0);
    await expect(stopped).toHaveCount(1);
    await selectSession(stopped);
    await expect(reply(page)).toBeVisible();
    const resumedPrompt = "明确发出才接回原会话";
    await composer(page).fill(resumedPrompt);
    await expect(sendMessage(page)).toBeEnabled();
    expect(sent("resume_slot")).toHaveLength(0);
    expect(sent("user_message")).toHaveLength(1);
    await sendMessage(page).click();
    await expect.poll(async () => (await world.cli("status")).active_workers).toBe(1);
    const resumed = (await world.cli("ps"))[0];
    expect(resumed.slot_id).toBe(first.slot_id); expect(resumed.session_id).toBe(first.session_id);
    expect(resumed.runtime_instance_id).not.toBe(first.runtime_instance_id);
    expect(sent("resume_slot")).toEqual([expect.objectContaining({ slot_id: first.slot_id, session_id: first.session_id })]);
    await expect(online).toHaveCount(1);
    await expect(nav.getByText(/待确认操作/)).toHaveCount(0);
    await expect(composer(page)).toBeEditable();
    await expect(reply(page)).toHaveCount(2);
    expect(sent("user_message")).toEqual([
      expect.objectContaining({ session_id: first.session_id, text: LOST_DRAFT }),
      expect.objectContaining({ session_id: first.session_id, text: resumedPrompt }),
    ]);

    // 两个标签都在 A；只有发起新建的标签进入 B。旧槽位不能被覆盖或收到换代通知。
    await selectSession(secondOnline);
    await expect(reply(second)).toHaveCount(2);
    const draft = "仅留在 A 的草稿";
    await composer(page).fill(draft);
    const before = wire.received.length;
    await secondNav.getByTestId("chat-new").click();
    await expect(firstMessageInput(second)).toHaveValue(freshDraft);
    expect(secondWire.sent.map(inner).filter((frame) => frame?.type === "start_slot")).toHaveLength(0);
    expect((await world.cli("status")).active_workers).toBe(1);
    const promptB = "另一端的新话题";
    await startLiveSession(second, secondWire, promptB);
    const slots = await world.cli("ps");
    expect(slots).toHaveLength(2);
    const bSlot = slots.find((slot: { slot_id: string }) => slot.slot_id !== resumed.slot_id);
    expect(bSlot.session_id).not.toBe(resumed.session_id);
    expect(bSlot.runtime_instance_id).not.toBe(resumed.runtime_instance_id);
    expect((await world.cli("status")).active_workers).toBe(2);
    await nav.getByTestId("chat-refresh").click();
    await expect(online).toHaveCount(2);
    await expect(composer(page)).toHaveValue(draft);
    await expect(page.locator(".pwa-message-list")).toContainText(LOST_DRAFT);
    await expect(page.locator(".pwa-message-list")).not.toContainText(promptB);
    await expect(second.locator(".pwa-message-list")).not.toContainText(LOST_DRAFT);
    expect(wire.received.slice(before).map(inner).filter((frame) => frame?.reason === "session_replaced")).toEqual([]);

    // A 换代不丢稿，不自动补发，也不影响第二标签的 B。
    await stopFixtureSlot(world, resumed);
    await expect(stopped).toHaveCount(1);
    await expect(composer(page)).toHaveValue(draft);
    await expect(reply(page)).toHaveCount(2);
    expect(sent("stop_slot")).toHaveLength(0);
    expect(sent("resume_slot")).toHaveLength(1);
    expect(sent("user_message")).toHaveLength(2);
    await sendMessage(page).click();
    await expect(online).toHaveCount(2);
    await expect(reply(page)).toHaveCount(3);
    expect(sent("user_message").map((frame) => frame?.text)).toEqual([LOST_DRAFT, resumedPrompt, draft]);
    expect(sent("user_message").at(-1)).toMatchObject({ session_id: resumed.session_id, text: draft });
    await expect(second.locator(".pwa-message-list")).not.toContainText(draft);
    await expect(page.locator(".pwa-message-list")).toContainText(draft);
    await expect(page.locator(".pwa-message-list")).not.toContainText(promptB);
    await expect(second.locator(".pwa-message-list")).toContainText(promptB);
    await expect(composer(second)).toHaveValue("");
    const current = await world.cli("ps");
    const currentA = current.find((slot: { slot_id: string }) => slot.slot_id === first.slot_id);
    expect(currentA).toMatchObject({ slot_id: first.slot_id, session_id: first.session_id });
    expect(currentA.runtime_instance_id).not.toBe(resumed.runtime_instance_id);
    expect(current).toContainEqual(expect.objectContaining({ slot_id: bSlot.slot_id, session_id: bSlot.session_id, runtime_instance_id: bSlot.runtime_instance_id }));

    // 模拟旧版留下的本地片段：同一 session_id 在别的槽位出现，不能赋予这份缓存恢复或发送能力。
    await seedReadOnlyHistory(page, world.device, first.slot_id, bSlot.session_id);
    await nav.getByTestId("chat-new").click();
    await page.reload();
    const oldHistory = sessionRows(nav, "history_only");
    await expect(oldHistory).toHaveCount(1);
    await selectSession(oldHistory);
    await expect(page.locator(".pwa-message-list")).toContainText("本地只读回归样本");
    await expect(page.getByPlaceholder("无法发送消息")).toBeDisabled();
    await selectSession(online.filter({ hasText: promptB }));
    await expect.poll(() => received("session_ready").some((frame) => frame?.session_id === bSlot.session_id)).toBe(true);
    await expect(page.locator(".pwa-message-list")).toContainText(promptB);
    await expect(page.locator(".pwa-message-list")).not.toContainText("本地只读回归样本");
    await Promise.all([nav, secondNav].map((navigation) => navigation.getByTestId("chat-new").click()));

    const owners = await world.cli("owners"); await world.cli("revoke", owners[0].short_id);
    for (const [tab, tabWire] of [[page, wire], [second, secondWire]] as const) {
      await expect.poll(() => tabWire.received.some((frame) => frame.type === "device_offline" && frame.device_id === world.device)).toBe(true);
      await expect(tab.getByRole("heading", { name: "当前没有在线电脑", exact: true })).toBeVisible();
      await expect(tab.getByTestId("chat-first-input")).not.toBeEditable();
    }
    const counts = await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = indexedDB.open("pi-air"); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
      const count = (store: string) => new Promise<number>((resolve) => { const request = db.transaction(store).objectStore(store).count(); request.onsuccess = () => resolve(request.result); });
      const result = { devices: await count("devices"), sessions: await count("sessions"), events: await count("events") }; db.close(); return result;
    });
    expect(counts.devices).toBe(1); expect(counts.sessions).toBeGreaterThan(0); expect(counts.events).toBeGreaterThan(0);
    expect(errors).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath("desktop.png"), fullPage: true });
    const helloBeforeHistory = sent("session_hello").length;
    const localOnly = await seedReadOnlyHistory(page, world.device, first.slot_id);
    await page.reload();
    await selectSession(sessionRows(nav, "device_offline").filter({ has: page.getByRole("button", { name: localOnly.slice(0, 8), exact: true }) }));
    await expect(page.locator(".pwa-message-list").getByText("本地只读回归样本", { exact: true })).toBeVisible();
    await expect(page.getByPlaceholder("无法发送消息")).toBeDisabled();
    expect(sent("session_hello")).toHaveLength(helloBeforeHistory);
    expect(sent("resume_slot")).toHaveLength(2);
    await page.screenshot({ path: testInfo.outputPath("history.png"), fullPage: true });
  } finally { await context.close(); await world.cleanup(); }
});

test("真实 Host：首条消息握手后只发一次，独立双 Owner 共享排队与撤回编辑", async ({ browser }) => {
  const world = await startWorld();
  const contexts = await Promise.all([browser.newContext({ serviceWorkers: "block" }), browser.newContext({ serviceWorkers: "block" })]);
  try {
    await world.cli("project", "add", world.project);
    await world.host(); await world.online();
    const [first, second] = contexts;
    await Promise.all(contexts.map((context) => prepareContext(context, world)));
    const page = await first.newPage(); const observer = await second.newPage();
    const wire = await observeWire(page, world, { holdFirstSessionReady: true });
    const other = await observeWire(observer, world, { holdFirstSessionReady: true });
    await pairPage(page, world, wire);
    await pairPage(observer, world, other);
    expect(await world.cli("owners")).toHaveLength(2);
    const firstPrompt = "fixture-hold 主消息";
    const queuedDraft = "将要撤回的排队正文";
    const senderMessages = () => wire.sent.map(inner).filter((frame) => frame?.type === "user_message");
    await submitFirstMessage(page, firstPrompt);
    await expect.poll(() => wire.received.map(inner).some((frame) => frame?.type === "start_slot_result" && frame.status === "ok")).toBe(true);
    await expect.poll(() => wire.received.some((frame) => inner(frame)?.type === "session_ready")).toBe(true);
    await selectSession(sessionRows(desktopNavigation(observer), "online"));
    await expect.poll(() => other.received.some((frame) => inner(frame)?.type === "session_ready")).toBe(true);
    const queued = composer(observer);
    const observerSend = observer.getByRole("button", { name: "发送消息", exact: true });
    await queued.fill(queuedDraft);
    await expect(observerSend).toBeDisabled();
    expect(senderMessages()).toHaveLength(0);
    expect(world.inputs).toHaveLength(0);
    wire.releaseFirstSessionReady();
    await expect.poll(() => typeof world.inputs[0]?.release).toBe("function");
    expect(senderMessages()).toEqual([expect.objectContaining({ text: firstPrompt })]);
    expect(wire.sent.filter((frame) => inner(frame)?.type === "start_slot")).toHaveLength(1);
    await expect(composer(page)).toHaveValue("");

    other.releaseFirstSessionReady();
    await expect(observerSend).toBeEnabled();
    await expect(queued).toHaveValue(queuedDraft);
    await observerSend.click();
    const queue = observer.getByRole("region", { name: "排队的消息" });
    await expect(observer.getByTestId("queued-messages-toggle")).toHaveAttribute("aria-expanded", "true");
    await expect(queue.getByText(queuedDraft)).toBeVisible();
    const shared = page.getByRole("region", { name: "排队的消息" });
    await expect(shared.getByText(queuedDraft)).toBeVisible();
    await composer(page).fill("暂未发送的草稿");
    await shared.getByRole("button", { name: /撤回编辑/ }).click();
    await expect(page.getByText("请先处理当前草稿。", { exact: true })).toBeVisible();
    expect(wire.sent.map(inner).filter(frame => frame?.type === "queued_message_clear")).toHaveLength(0);
    await queue.getByRole("button", { name: /撤回编辑/ }).click();
    await expect(shared.getByText(queuedDraft)).toHaveCount(0);
    await expect(composer(page)).toHaveValue("暂未发送的草稿");
    await composer(page).fill("");
    await expect(queued).toHaveValue(queuedDraft);
    await queued.fill("编辑后的正式消息");
    await observerSend.click();
    world.inputs.find((input: { release?: () => void }) => input.release)?.release?.();
    for (const tab of [page, observer]) {
      await expect(tab.locator(".pwa-message-list").getByText("编辑后的正式消息", { exact: true })).toBeVisible();
      await expect(reply(tab)).toHaveCount(2);
    }
    expect(world.inputs).toHaveLength(2);
    expect(world.inputs[1].text).toContain("编辑后的正式消息");
    await page.reload();
    await expect(reply(page)).toHaveCount(2);
    await expect(composer(page)).toHaveValue("");
    await desktopNavigation(page).getByTestId("chat-new").click();
    await expect(page.getByTestId("chat-first-input")).toHaveValue("");
    expect(senderMessages()).toEqual([expect.objectContaining({ text: firstPrompt })]);
    expect(world.inputs).toHaveLength(2);

    // 在已停止会话的输入区提交，必须恢复原槽位和会话，再投递一条普通消息。
    const nav = desktopNavigation(page);
    const original = (await world.cli("ps"))[0];
    await stopFixtureSlot(world, original);
    const stopped = sessionRows(nav, "stopped");
    await selectSession(stopped);
    await expect(stopped.locator(".pwa-chat-session-select")).toHaveAttribute("aria-current", "true");
    const resumedPrompt = "恢复原会话后的首条消息";
    await composer(page).fill(resumedPrompt);
    await sendMessage(page).click();
    await expect.poll(() => senderMessages().map((message) => message?.text)).toEqual([firstPrompt, resumedPrompt]);
    const controlRequests = wire.sent.filter((frame) => frame.purpose === "control").map(inner);
    expect(controlRequests.filter((frame) => frame?.type === "resume_slot")).toEqual([
      expect.objectContaining({ slot_id: original.slot_id, session_id: original.session_id }),
    ]);
    expect(controlRequests.filter((frame) => frame?.type === "start_slot")).toHaveLength(1);
    await expect(reply(page)).toHaveCount(3);
    const resumed = (await world.cli("ps"))[0];
    expect(resumed).toMatchObject({ slot_id: original.slot_id, session_id: original.session_id });
    expect(resumed.runtime_instance_id).not.toBe(original.runtime_instance_id);
    expect(world.inputs).toHaveLength(3);
  } finally { await Promise.all(contexts.map((context) => context.close())); await world.cleanup(); }
});

test("真实 Host：冷启动首条直接在途，停机保留对话，普通发送才携附件恢复原会话", async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
  try {
    await world.cli("project", "add", world.project);
    await world.host(); await world.online(); await prepareContext(context, world);
    const page = await context.newPage();
    const wire = await observeWire(page, world);
    await pairPage(page, world, wire);
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { name: "开始新会话", exact: true })).toHaveClass("pwa-sr-only");
    await expect(main.locator(".pwa-chat-new-mark")).toBeVisible();
    expect(await world.cli("ps")).toHaveLength(0);
    await main.evaluate((node) => {
      const initial = node.querySelector(".pwa-chat-empty-slot");
      const phases: string[] = [];
      const watch = new MutationObserver(() => {
        const slot = node.querySelector(".pwa-chat-empty-slot");
        const phase = !slot ? "gone" : slot !== initial ? "remounted" : slot.hasAttribute("data-leaving") ? "leaving" : "initial";
        if (phases.at(-1) !== phase) phases.push(phase);
        if (node.textContent?.includes("向 Pi 发送消息开始。") || node.querySelector(".pwa-chat-empty:not(.pwa-chat-empty-slot *)")) {
          node.setAttribute("data-test-unexpected-empty", "true");
        }
        node.setAttribute("data-test-empty-phases", phases.filter((value) => value !== "initial").join(","));
      });
      watch.observe(node, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["data-leaving"] });
    });
    const prompt = "空闲首条直接进入在途";
    await startLiveSession(page, wire, prompt);
    const received = (type: string) => wire.received.map(inner).filter((frame) => frame?.type === type);
    const sent = (type: string) => wire.sent.map(inner).filter((frame) => frame?.type === type);
    expect(sent("start_slot")).toHaveLength(1);
    expect(sent("user_message")).toEqual([expect.objectContaining({ text: prompt })]);
    const snapshots = () => received("queued_message_state").map(frame => frame?.items);
    await expect.poll(() => snapshots().at(-1)).toEqual([]);
    expect(snapshots().flat()).toHaveLength(0);
    await expect(main).toHaveAttribute("data-test-empty-phases", "leaving,gone");
    expect(await main.getAttribute("data-test-unexpected-empty")).toBeNull();
    const original = (await world.cli("ps"))[0];

    await page.getByRole("button", { name: "收起侧栏", exact: true }).click();
    const topbar = main.locator(".pwa-title-bar");
    const status = topbar.getByRole("button", { name: "会话状态", exact: true });
    await expect(status).toBeVisible();
    const instanceControls = topbar.getByRole("button", { name: /会话操作|停止实例|恢复会话/ });
    await expect(instanceControls).toHaveCount(0);
    await stopFixtureSlot(world, original);
    await expect(composer(page)).toBeEditable();
    await expect(instanceControls).toHaveCount(0);
    await expect(firstMessageInput(page)).toHaveCount(0);
    await expect(reply(page)).toBeVisible();

    const followup = "恢复后继续原会话";
    const fileName = "resume-attachment.txt";
    const content = Buffer.from("停止时所选的附件原件\n");
    await composer(page).fill(followup);
    await main.locator("input[type=file][multiple]").setInputFiles({ name: fileName, mimeType: "text/plain", buffer: content });
    await expect(main.getByRole("group", { name: fileName, exact: true })).toBeVisible();
    await expect(sendMessage(page)).toBeEnabled();
    expect((await world.cli("status")).active_workers).toBe(0);
    expect(sent("resume_slot")).toHaveLength(0);
    expect(sent("attachment_begin")).toHaveLength(0);
    expect(sent("user_message")).toHaveLength(1);

    await sendMessage(page).click();
    await expect(reply(page)).toHaveCount(2);
    await expect(main.locator(".pwa-user-row:not(.pwa-pending) .pwa-attachment-card").filter({ hasText: fileName })).toBeVisible();
    expect(sent("start_slot")).toHaveLength(1);
    expect(sent("stop_slot")).toHaveLength(0);
    expect(sent("resume_slot")).toEqual([expect.objectContaining({ slot_id: original.slot_id, session_id: original.session_id })]);
    expect(sent("attachment_begin")).toEqual([expect.objectContaining({ session_id: original.session_id,
      file_name: fileName, byte_length: content.length, sha256: createHash("sha256").update(content).digest("hex") })]);
    const complete = received("attachment_state").find(frame => frame?.status === "complete");
    expect(complete?.attachment).toMatchObject({ attachment_id: expect.any(String), file_name: fileName });
    expect(sent("user_message")).toEqual([
      expect.objectContaining({ text: prompt }),
      expect.objectContaining({ session_id: original.session_id, text: followup,
        attachment_ids: [(complete?.attachment as { attachment_id: string }).attachment_id] }),
    ]);
    const [resumed] = await world.cli("ps");
    expect(resumed).toMatchObject({ slot_id: original.slot_id, session_id: original.session_id });
    expect(resumed.runtime_instance_id).not.toBe(original.runtime_instance_id);
    expect(world.inputs).toHaveLength(2);
    expect(world.inputs[1].text).toContain(fileName);
  } finally { await context.close(); await world.cleanup(); }
});

test("项目和槽位分页、unknown 禁止恢复、移动 Drawer 与配对焦点/Escape", async ({ browser }, testInfo) => {
  const world = await startWorld();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
  try {
    for (let index = 0; index < 33; index += 1) {
      const directory = join(world.scratch, `project-${index.toString().padStart(2, "0")}`); mkdirSync(directory);
      await world.cli("project", "add", directory);
    }
    const statePath = join(world.root, "state.json");
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    state.slots = Array.from({ length: 33 }, () => ({ slot_id: randomUUID(), project_id: state.projects[0].project_id, session_id: randomUUID(), state: "unknown" }));
    writeFileSync(statePath, JSON.stringify(state));
    await world.host(); await world.online(); await prepareContext(context, world);
    const page = await context.newPage(); const wire = await observeWire(page, world);
    await pairPage(page, world, wire);
    const target = page.getByTestId("chat-target-project");
    await expect(target).toBeEnabled();
    await target.click();
    const projects = page.getByTestId("chat-project");
    await expect(projects).toHaveCount(32);
    await page.getByTestId("chat-more-projects").click();
    await expect(projects).toHaveCount(33);
    expect(wire.sent.map(inner).some((frame) => frame?.type === "list_projects" && typeof frame.cursor === "string")).toBe(true);
    await page.keyboard.press("Escape");
    await expect(projects.first()).not.toBeVisible();
    await expect(target).toBeFocused();

    const before = await page.evaluate(() => document.body.style.overflow);
    const trigger = page.locator(".pwa-session-trigger");
    const sheet = page.locator(".pwa-session-sheet");
    const unknown = sessionRows(sheet, "unknown");
    await trigger.focus(); await trigger.click();
    await expect(sheet).toBeVisible();
    await expect(sheet.getByTestId("chat-new")).toBeVisible();
    await expect(unknown).toHaveCount(32);
    const scroll = sheet.locator(".pwa-navigation-scroll");
    await scroll.hover();
    await page.mouse.wheel(0, 2400);
    await expect(unknown).toHaveCount(33);
    expect(wire.sent.map(inner).some((frame) => frame?.type === "list_slots" && typeof frame.cursor === "string")).toBe(true);
    expect(await scroll.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
    await unknown.last().scrollIntoViewIfNeeded();
    await expect(unknown.last()).toBeInViewport();
    await scroll.evaluate((node) => { node.scrollTop = 0; });
    await page.keyboard.press("Escape"); await expect(sheet).not.toBeVisible();
    await expect(trigger).toBeFocused();
    await expect.poll(() => page.evaluate(() => document.body.style.overflow)).toBe(before);
    await trigger.click();
    await selectSession(unknown.first());
    await expect(sheet).not.toBeVisible();
    await expect(page.locator(".pwa-composer").getByRole("status").filter({ hasText: /^状态未知，禁止恢复$/ })).toBeVisible();
    await expect(page.getByPlaceholder("无法发送消息")).toBeDisabled();
    expect(wire.sent.filter((frame) => inner(frame)?.type === "stop_slot")).toHaveLength(0);
    expect(wire.sent.filter((frame) => inner(frame)?.type === "resume_slot")).toHaveLength(0);
    expect(wire.sent.filter((frame) => inner(frame)?.type === "start_slot")).toHaveLength(0);
    await page.screenshot({ path: testInfo.outputPath("mobile.png"), fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally { await context.close(); await world.cleanup(); }
});

test("真实 Host：原生创建时间齐全时只在下翻后请求第二页", async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
  try {
    const project = await world.cli("project", "add", world.project);
    const statePath = join(world.root, "state.json");
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    const sessions = join(world.agentDir, "sessions");
    mkdirSync(sessions, { recursive: true });
    state.slots = Array.from({ length: 33 }, (_, index) => {
      const session_id = randomUUID();
      const sessionPath = join(sessions, `${session_id}.jsonl`);
      const timestamp = new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString();
      writeFileSync(sessionPath, JSON.stringify({ type: "session", version: 3, id: session_id, cwd: world.project, timestamp }) + "\n");
      const { dev, ino } = statSync(sessionPath, { bigint: true });
      return { slot_id: randomUUID(), project_id: project.project_id, session_id, sessionPath, state: "stopped", fileIdentity: `${dev}:${ino}` };
    });
    writeFileSync(statePath, JSON.stringify(state));
    await world.host(); await world.online(); await prepareContext(context, world);
    const page = await context.newPage();
    const wire = await observeWire(page, world);
    await pairPage(page, world, wire);
    const nav = desktopNavigation(page);
    const rows = sessionRows(nav, "stopped");
    const cursors = () => wire.sent.map(inner).filter(frame => frame?.type === "list_slots" && typeof frame.cursor === "string");
    await expect(rows).toHaveCount(32);
    const first = wire.received.map(inner).find(frame => frame?.type === "list_slots_result")?.result as { items: unknown[]; next_cursor: string };
    expect(first.items).toHaveLength(32);
    for (const item of first.items) expect(item).toMatchObject({ created_at: expect.any(Number) });
    await nav.locator(".pwa-navigation-scroll").hover();
    expect(cursors()).toHaveLength(0);
    await page.mouse.wheel(0, 2400);
    await expect(rows).toHaveCount(33);
    expect(cursors()).toEqual([expect.objectContaining({ cursor: first.next_cursor })]);
  } finally { await context.close(); await world.cleanup(); }
});

function recordRouteOrder(wire: { sent: Wire[]; received: Wire[] }) {
  const routes: { direction: "sent" | "received"; route: Wire; payload: Record<string, unknown> }[] = [];
  // 两个现成数组分别记录收发；在同一回调里记下跨方向顺序，不改动任何帧或转发。
  for (const direction of ["sent", "received"] as const) {
    const frames = wire[direction];
    const push = frames.push.bind(frames);
    frames.push = (...added) => {
      for (const route of added) {
        const payload = inner(route);
        if (payload) routes.push({ direction, route, payload });
      }
      return push(...added);
    };
  }
  return routes;
}

for (const firstDelivery of ["模板", "附件"]) test(`同一 Relay 双 Host：第二台读取冷目录，确认模型与思考后投递${firstDelivery}首条消息`, async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
  try {
    const peerHostname = "air-browser-peer";
    const peer = await world.createPeer(peerHostname);
    const peerDirectory = join(peer.scratch, "second-project");
    const templateName = "second-host-prompt";
    const templateBody = "第二台电脑独有的提示模板";
    const promptDirectory = join(peerDirectory, ".pi", "prompts");
    mkdirSync(promptDirectory, { recursive: true });
    writeFileSync(join(promptDirectory, `${templateName}.md`), `${templateBody}\n$ARGUMENTS\n`);
    const peerSettings = join(peer.agentDir, "settings.json");
    // 冷目录的默认档位是 medium；给第二台独立设为 low，确保用户选择 medium 确实产生覆盖。
    writeFileSync(peerSettings, JSON.stringify({ ...JSON.parse(readFileSync(peerSettings, "utf8")), defaultThinkingLevel: "low" }));
    const firstProject = await world.cli("project", "add", world.project);
    const secondProject = await peer.cli("project", "add", peerDirectory);
    await Promise.all([world.host(), peer.host(world.server!.port)]);
    await Promise.all([world.online(), peer.online()]);
    await prepareContext(context, world);
    const page = await context.newPage();
    const wire = await observeWire(page, world);
    await pairPage(page, world, wire);
    const nav = desktopNavigation(page);
    const online = sessionRows(nav, "online");
    const firstPrompt = "第一台电脑上的独立消息";
    const secondText = "第二台电脑上的独立消息";
    const templatePrompt = `/${templateName} ${secondText}`;
    await startLiveSession(page, wire, firstPrompt);
    const routes = recordRouteOrder(wire);

    const computers = nav.getByRole("button", { name: /^全部电脑/ });
    await computers.click();
    await page.getByRole("button", { name: "配对新电脑", exact: true }).click();
    await finishPairing(page, peer);
    await expect(computers).toContainText("2/2 台在线");
    await nav.getByTestId("chat-new").click();
    const computerTarget = page.getByTestId("chat-target-computer");
    await computerTarget.click();
    await expect(page.getByTestId("chat-computer")).toHaveCount(2);
    await page.keyboard.press("Escape");
    await expect(computerTarget).toBeFocused();
    await computerTarget.click();
    await page.getByTestId("chat-computer").filter({ hasText: peerHostname }).click();
    await expect(computerTarget).toContainText(peerHostname);
    const projectTarget = page.getByTestId("chat-target-project");
    await projectTarget.click();
    const secondChoice = page.getByTestId("chat-project").filter({ hasText: secondProject.name });
    await secondChoice.click();
    await expect(projectTarget).toContainText(secondProject.name);

    const modelChip = page.getByRole("button", { name: /^模型与思考设置/ });
    await expect(modelChip).toHaveAccessibleName(/Synthetic 1.*思考级别 off$/);
    await modelChip.click();
    await page.getByRole("button", { name: /^切换模型/ }).click();
    await page.getByRole("button", { name: /\bsynthetic-thinking\b/ }).click();
    await expect(modelChip).toHaveAccessibleName(/Synthetic reasoning.*思考级别 off$/);
    const effort = page.getByRole('slider', { name: '思考级别', exact: true });
    await effort.press('End');
    await expect(effort).toHaveAttribute('aria-valuetext', 'high');
    await effort.press('ArrowLeft');
    await expect(modelChip).toHaveAccessibleName(/Synthetic reasoning.*思考级别 medium$/);
    await page.keyboard.press('Escape');

    await page.getByRole("button", { name: "Pi 命令", exact: true }).click();
    const template = page.getByRole("region", { name: "Pi 命令", exact: true }).getByRole("button", { name: `/${templateName}`, exact: true });
    await expect(template).toHaveAccessibleDescription(/^模板/);
    await template.click();
    const input = firstMessageInput(page);
    await expect(input).toHaveValue(`/${templateName} `);
    await input.press("End");
    await page.keyboard.insertText(secondText);
    await expect(input).toHaveValue(templatePrompt);
    const addFile = page.getByRole("button", { name: "添加附件", exact: true });
    await expect(addFile).toBeDisabled();

    for (const type of ["inspect_project_launch", "list_project_models", "list_project_commands"]) {
      const request = routes.find(({ direction, route, payload }) => direction === "sent" && route.device_id === peer.device &&
        route.purpose === "control" && payload.type === type && payload.project_id === secondProject.project_id);
      expect(request, type).toBeDefined();
      expect(routes).toContainEqual(expect.objectContaining({ direction: "received",
        route: expect.objectContaining({ device_id: peer.device, purpose: "control", target: request?.route.target }),
        payload: expect.objectContaining({ type: `${type}_result`, status: "ok", in_reply_to: request?.payload.request_id,
          target_channel_id: request?.payload.channel_id }),
      }));
    }
    expect(await world.cli("ps")).toHaveLength(1);
    expect(await peer.cli("ps")).toHaveLength(0);
    expect(peer.inputs).toHaveLength(0);
    expect(routes.filter(({ route, payload }) => route.device_id === peer.device &&
      (route.purpose === "session" || payload.type === "start_slot"))).toEqual([]);

    // 模板和附件互斥，两条路径都从第二台的零 Worker 状态首发。
    if (firstDelivery === "模板") {
      await firstMessageSend(page).click();
      await expect(reply(page)).toBeVisible();
      // 线路上传原始调用，正式时间线展示 Pi 展开后的原生消息。
      await expect(page.locator(".pwa-message-list").getByText(`${templateBody} ${secondText}`, { exact: true })).toBeVisible();
      await expect(online.getByRole("button", { name: secondText, exact: true })).toHaveAttribute("aria-current", "true");
      await expect(page.getByRole("heading", { level: 1, name: secondText, exact: true })).toBeVisible();
      expect(peer.inputs).toHaveLength(1);
      expect(peer.inputs[0].text).toContain(templateBody);
      expect(peer.inputs[0].text).toContain(secondText);
      expect(peer.inputs[0].text).not.toContain(firstPrompt);
      expect(world.inputs).toHaveLength(1);
      expect(routes.filter(({ direction, payload }) => direction === "sent" && payload.type === "user_message"))
        .toMatchObject([{ route: { device_id: peer.device }, payload: { text: templatePrompt } }]);
      return;
    }
    await page.getByRole("button", { name: `模板 · ${templateName}`, exact: true }).click();
    await page.getByRole("button", { name: "移除引用", exact: true }).click();
    await expect(input).toHaveValue(secondText);
    await expect(addFile).toBeEnabled();
    const fileName = "second-host-attachment.txt";
    const content = Buffer.from("第二台电脑的附件原件\n");
    await page.locator("input[type=file][multiple]").setInputFiles({ name: fileName, mimeType: "text/plain", buffer: content });
    await expect(page.getByRole("group", { name: fileName, exact: true })).toBeVisible();
    expect(await peer.cli("ps")).toHaveLength(0);
    expect(routes.some(({ route, payload }) => route.device_id === peer.device &&
      (route.purpose === "session" || payload.type === "start_slot"))).toBe(false);

    await page.emulateMedia({ reducedMotion: "no-preference" });
    const sample = await page.evaluateHandle(() => {
      const frames: { same: boolean; tiles: number; cards: number; opacity: number }[] = [];
      let first: Element | null = null;
      let running = true;
      const tick = () => {
        const bubble = document.querySelector(".pwa-message.user");
        if (bubble) first ??= bubble;
        let opacity = 1;
        for (let node = bubble; node; node = node.parentElement) opacity *= Number(getComputedStyle(node).opacity);
        if (first) frames.push({ same: first === bubble, tiles: document.querySelectorAll(".pwa-attachment-tile").length,
          cards: document.querySelectorAll(".pwa-message.user .pwa-attachment-card").length, opacity });
        if (running) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      return () => { running = false; return frames; };
    });
    await firstMessageSend(page).click();
    await expect(page.locator(".pwa-message-list").getByText(secondText, { exact: true })).toBeVisible();
    await expect(page.locator(".pwa-message-list .pwa-attachment-card button.pwa-attachment-open").filter({ hasText: fileName })).toBeVisible();
    await expect(page.getByTestId("chat-target-project")).toHaveCount(0);
    await expect(composer(page)).toHaveValue("");
    await expect(reply(page)).toBeVisible();
    await expect(composer(page)).toBeEnabled();
    await expect(page.locator(".pwa-user-row:not(.pwa-pending) .pwa-attachment-card")).toHaveCount(1);
    const frames = await sample.evaluate(finish => finish());
    await sample.dispose();
    expect(frames.some(frame => frame.tiles === 1 && frame.opacity > 0 && frame.opacity < 1)).toBe(true);
    expect(frames.every(frame => frame.same && frame.tiles + frame.cards === 1)).toBe(true);
    expect(frames.at(-1)).toMatchObject({ cards: 1, opacity: 1 });
    const peerSlots = await peer.cli("ps");
    expect(peerSlots).toHaveLength(1);
    expect(peerSlots[0]).toMatchObject({ project_id: secondProject.project_id });
    assertPeerLaunchHandoff(routes, peer.device, peerSlots[0], secondText, fileName, content);

    await expect(online).toHaveCount(2);
    const firstRow = online.filter({ hasText: `air-browser-host · ${firstProject.name}` });
    const secondRow = online.filter({ hasText: `${peerHostname} · ${secondProject.name}` });
    // 移除引用后侧栏与顶栏只取原文，不带附件名或模板正文。
    const secondPreview = secondRow.getByRole("button", { name: secondText, exact: true });
    const heading = page.getByRole("heading", { level: 1, name: secondText, exact: true });
    expect(routes.some(({ direction, route, payload }) => direction === "received" && route.device_id === peer.device &&
      payload.type === "session_name_changed" && payload.session_id === peerSlots[0].session_id && payload.session_name === secondText)).toBe(true);
    await expect(secondPreview).toHaveAttribute("aria-current", "true");
    await expect(heading).toBeVisible();
    const timeline = page.locator(".pwa-message-list");
    const attachment = timeline.locator(".pwa-attachment-card button.pwa-attachment-open").filter({ hasText: fileName });
    const firstComputer = page.getByRole("dialog").getByRole("button", { name: "air-browser-host 在线", exact: true });
    await computers.click();
    await firstComputer.click();
    await expect(online).toHaveCount(1);
    await expect(firstRow).toBeVisible();
    await expect(heading).toBeVisible();
    await expect(attachment).toBeVisible();
    await nav.getByRole("button", { name: /^air-browser-host/ }).click();
    await page.getByRole("dialog").getByRole("button", { name: "全部电脑", exact: true }).click();
    await expect(secondPreview).toHaveAttribute("aria-current", "true");
    await selectSession(firstRow);
    await expect(timeline.getByText(firstPrompt, { exact: true })).toBeVisible();
    await expect(secondPreview).toBeVisible();
    await expect(secondPreview).not.toHaveAttribute("aria-current", "true");
    await expect(timeline.getByText(secondText, { exact: true })).toHaveCount(0);
    await expect(attachment).toHaveCount(0);
    await selectSession(secondRow);
    await expect(timeline.getByText(secondText, { exact: true })).toBeVisible();
    await expect(attachment).toBeVisible();
    await expect(timeline.getByText(firstPrompt, { exact: true })).toHaveCount(0);
    expect(wire.sent.filter(frame => inner(frame)?.type === "session_hello").map(frame => frame.device_id)).toEqual([world.device, peer.device]);
    await computers.click();
    await firstComputer.click();
    await expect(online).toHaveCount(1);
    await nav.getByTestId("chat-new").click();
    await expect(computerTarget).toContainText("air-browser-host");
    await expect(projectTarget).toContainText(firstProject.name);
    expect(wire.sent.filter((frame) => inner(frame)?.type === "start_slot").map((frame) => frame.device_id)).toEqual([world.device, peer.device]);
    expect(wire.sent.filter((frame) => inner(frame)?.type === "user_message").map((frame) => frame.device_id)).toEqual([world.device, peer.device]);
    expect(world.inputs).toHaveLength(1);
    expect(peer.inputs).toHaveLength(1);
    expect(world.inputs[0].text).toContain(firstPrompt);
    expect(world.inputs[0].text).not.toContain(secondText);
    expect(peer.inputs[0].text).not.toContain(templateBody);
    expect(peer.inputs[0].text).toContain(secondText);
    expect(peer.inputs[0].text).toContain(fileName);
    expect(peer.inputs[0].text).not.toContain(firstPrompt);
  } finally { await context.close(); await world.cleanup(); }
});

function assertPeerLaunchHandoff(routes: ReturnType<typeof recordRouteOrder>, deviceId: string,
  slot: { slot_id: string; session_id: string; runtime_instance_id: string }, text: string, fileName: string, content: Buffer) {
  const routeScope = { device_id: deviceId, purpose: "session",
    target: { kind: "session", endpoint_id: slot.slot_id, runtime_instance_id: slot.runtime_instance_id } };
  const ready = routes.find(({ direction, route, payload }) => direction === "received" && route.device_id === deviceId &&
    payload.type === "session_ready" && payload.session_id === slot.session_id);
  expect(ready?.route).toMatchObject(routeScope);
  const scope = { session_id: slot.session_id, channel_id: ready?.payload.target_channel_id, leaf_id: ready?.payload.leaf_id };
  const replyScope = { target_channel_id: scope.channel_id };
  const capabilities = routes.find(({ direction, route, payload }) => direction === "received" && route.device_id === deviceId &&
    payload.type === "attachment_capabilities" && payload.session_id === scope.session_id && payload.target_channel_id === scope.channel_id);
  expect(capabilities?.route).toMatchObject(routeScope);
  const uploadScope = { upload_scope: capabilities?.payload.upload_scope, session_id: scope.session_id };
  const attachment = { file_name: fileName, mime_type: "text/plain", byte_length: content.byteLength,
    sha256: createHash("sha256").update(content).digest("hex") };
  const model = { provider: "fixture", id: "synthetic-thinking" };
  const handoff = routes.filter(({ payload }) =>
    ["list_models", "models_list", "attachment_begin", "attachment_finish", "user_message"].includes(String(payload.type)) ||
    (payload.type === "attachment_state" && payload.status === "complete"));
  expect(handoff).toMatchObject([
    { direction: "sent", route: routeScope, payload: { ...scope, type: "list_models" } },
    { direction: "received", route: routeScope, payload: { ...replyScope, type: "models_list", current: model, thinking_level: "medium",
      truncated: false, available_thinking_levels: ["off", "minimal", "low", "medium", "high"] } },
    { direction: "sent", route: routeScope, payload: { ...uploadScope, channel_id: scope.channel_id, type: "attachment_begin", ...attachment } },
    { direction: "sent", route: routeScope, payload: { ...uploadScope, channel_id: scope.channel_id, type: "attachment_finish" } },
    { direction: "received", route: routeScope, payload: { ...uploadScope, ...replyScope, type: "attachment_state", status: "complete", attachment } },
    { direction: "sent", route: routeScope, payload: { ...scope, type: "user_message", text } },
  ]);
  const [readbackRequest, readback, begin, finish, complete, message] = handoff.map(({ payload }) => payload);
  expect(routes.some(({ route, payload }) => route.device_id === deviceId && "model_thinking_levels" in payload)).toBe(false);
  expect(readback.in_reply_to).toBe(readbackRequest.id);
  expect(finish.upload_id).toBe(begin.upload_id);
  expect(complete.upload_id).toBe(begin.upload_id);
  expect(complete.in_reply_to).toBe(finish.id);
  expect(message.attachment_ids).toEqual([(complete.attachment as { attachment_id: string }).attachment_id]);
}
