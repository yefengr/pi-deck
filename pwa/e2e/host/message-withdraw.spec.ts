import { readFileSync } from "node:fs";
import { expect, test, type Page } from "playwright/test";
import {
  composer, desktopNavigation, inner, observeWire, pairPage, prepareContext, resourceFrame, selectSession,
  sessionRows, startLiveSession, startWorld, type Wire,
} from "./fixture";

type ObservedWire = { sent: Wire[]; received: Wire[] };
const A = "撤回验证：保留的第一轮";
const B = "撤回验证：要编辑的中间轮";
const C = "撤回验证：应离开上下文的后续轮";
const userRow = (page: Page, text: string) => page.locator(".pwa-user-row").filter({ has: page.getByText(text, { exact: true }) });
const withdrawn = (wire: ObservedWire) => wire.received.map(inner).filter(frame => frame?.type === "action_ok"
  && frame.action === "session_message_withdraw" && frame.phase === "completed");

async function sendRound(page: Page, wire: ObservedWire, text: string) {
  // 前一轮结束与冷启动交接都完成后再编辑，避免把上一轮的结束事件算作本轮完成。
  await expect(page.locator(".pwa-composer-stop")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "撤回编辑", exact: true }).last()).toBeEnabled();
  // run_end 早于输入框收起动画结束，等待上一轮交接完成，不能重试填值掩盖草稿丢失。
  await expect(page.locator(".pwa-chat-footer[data-own-send]")).toHaveCount(0);
  await expect(composer(page)).toBeEditable();
  const sentFrom = wire.sent.length;
  await composer(page).fill(text);
  await expect(composer(page)).toHaveValue(text);
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  const request = () => wire.sent.slice(sentFrom).map(inner).find(frame => frame?.type === "user_message" && frame.text === text);
  await expect.poll(() => request()?.id).toBeTruthy();
  const group = () => wire.received.map(inner).find(frame => frame?.type === "user_message_status"
    && frame.status === "committed" && frame.client_request_id === request()?.client_request_id)?.group_id;
  await expect.poll(group).toBeTruthy();
  await expect.poll(() => wire.received.map(inner).some(frame => {
    const event = frame?.event as { kind?: string; group_id?: string } | undefined;
    return frame?.type === "timeline_event" && event?.kind === "run_end" && event.group_id === group();
  })).toBe(true);
  await expect(userRow(page, text).getByRole("button", { name: "撤回编辑", exact: true })).toBeEnabled();
  await expect(composer(page)).toHaveValue("");
  await expect(composer(page)).toBeEditable();
}

async function fillComposer(page: Page, text: string) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await composer(page).fill(text);
    try {
      await expect(composer(page)).toHaveValue(text, { timeout: 500 });
      return;
    } catch { /* 受控输入在实时状态重绘期间可能丢失一次 input，重试同一用户动作。 */ }
  }
  await expect(composer(page)).toHaveValue(text);
}

async function openWithdrawal(page: Page, text: string) {
  await userRow(page, text).locator(".pwa-user-bubble-frame").hover();
  await userRow(page, text).getByRole("button", { name: "撤回编辑", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("不会回滚");
  return dialog;
}

async function withdraw(page: Page, wire: ObservedWire, text: string, beforeConfirm?: () => Promise<void>) {
  const before = withdrawn(wire).length;
  const dialog = await openWithdrawal(page, text);
  await beforeConfirm?.();
  await dialog.getByRole("button", { name: "撤回编辑", exact: true }).click();
  await expect.poll(() => withdrawn(wire).length).toBe(before + 1);
  await expect(dialog).not.toBeVisible();
  await expect(composer(page)).toBeEditable();
}

async function pickFile(page: Page, name: string, content: string | Buffer) {
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"), page.getByRole("button", { name: "添加附件", exact: true }).click(),
  ]);
  await chooser.setFiles(typeof content === "string" ? { name, mimeType: "text/plain", buffer: Buffer.from(content) }
    : { name, mimeType: "image/png", buffer: content });
  await expect(page.getByRole("button", { name: `移除 ${name}`, exact: true })).toBeVisible();
}

test("中间消息撤回先回填再同步；新请求排除旧尾段，同会话旧分支仍保留", async ({ browser }, testInfo) => {
  const requests: string[] = [];
  const world = await startWorld({ modelToolCall: body => { requests.push(JSON.stringify(body.messages)); return undefined; } });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block",
    recordVideo: { dir: testInfo.outputPath("video"), size: { width: 1280, height: 900 } } });
  try {
    await world.cli("project", "add", world.project);
    await world.host(); await world.online(); await prepareContext(context, world);
    const page = await context.newPage();
    const wire = await observeWire(page, world);
    await pairPage(page, world, wire);
    await startLiveSession(page, wire, A);
    await sendRound(page, wire, B);
    await sendRound(page, wire, C);
    const original = (await world.cli("ps"))[0];
    const stored = world.state().slots.find((slot: { slot_id: string }) => slot.slot_id === original.slot_id);
    const originalFile = readFileSync(stored.sessionPath, "utf8");
    const watcher = await context.newPage();
    const other = await observeWire(watcher, world);
    await watcher.goto(`${world.baseURL}/app`);
    await expect(composer(watcher)).toBeEditable();
    await expect(userRow(watcher, C)).toBeVisible();
    await composer(watcher).fill("观察页面的私有草稿");

    const cancelled = await openWithdrawal(page, B);
    await page.keyboard.press("Escape");
    await expect(cancelled).not.toBeVisible();
    await expect(userRow(page, B).getByRole("button", { name: "撤回编辑", exact: true })).toBeFocused();
    expect(wire.sent.map(inner).filter(frame => frame?.type === "session_message_withdraw")).toHaveLength(0);
    await page.screenshot({ path: testInfo.outputPath("before-withdraw.png") });

    await withdraw(page, wire, B);
    await expect(composer(page)).toHaveValue(B);
    await expect(composer(page)).toBeFocused();
    for (const tab of [page, watcher]) {
      await expect(userRow(tab, A)).toBeVisible();
      await expect(userRow(tab, B)).toHaveCount(0);
      await expect(userRow(tab, C)).toHaveCount(0);
    }
    await expect(composer(watcher)).toHaveValue("观察页面的私有草稿");
    const observerChannels = new Set(other.sent.map(inner).filter(frame => frame?.type === "session_hello").map(frame => frame?.channel_id));
    expect(withdrawn(other).some(frame => observerChannels.has(frame?.target_channel_id))).toBe(false);
    expect(world.inputs).toHaveLength(3);
    const result = withdrawn(wire)[0]!;
    const frames = wire.received.map(inner);
    const terminalIndex = frames.findIndex(frame => frame !== null && frame.in_reply_to === result.in_reply_to && frame.phase === "completed");
    const resetIndex = frames.findIndex((frame, index) => index > terminalIndex && frame?.type === "reset"
      && frame.target_channel_id === result.target_channel_id && frame.reason === "branch_changed");
    expect(result.draft).not.toHaveProperty("text");
    expect(terminalIndex).toBeGreaterThan(-1);
    expect(resetIndex).toBeGreaterThan(terminalIndex);
    await expect(page.getByRole("button", { name: "发送消息", exact: true })).toBeEnabled();
    await page.screenshot({ path: testInfo.outputPath("after-withdraw.png") });

    const edited = "撤回验证：新的第二轮";
    await sendRound(page, wire, edited);
    expect(requests).toHaveLength(4);
    expect(requests.at(-1)).toContain(A);
    expect(requests.at(-1)).toContain(edited);
    expect(requests.at(-1)).not.toContain(B);
    expect(requests.at(-1)).not.toContain(C);
    expect(readFileSync(stored.sessionPath, "utf8").startsWith(originalFile)).toBe(true);
    expect((await world.cli("ps"))[0]).toMatchObject({ slot_id: original.slot_id,
      session_id: original.session_id, runtime_instance_id: original.runtime_instance_id });
    await page.reload();
    await expect(userRow(page, edited)).toBeVisible();
    await expect(userRow(page, C)).toHaveCount(0);

    await page.setViewportSize({ width: 390, height: 844 });
    await composer(page).fill("撤回时保留现有文字草稿");
    await withdraw(page, wire, edited);
    await expect(composer(page)).toHaveValue("撤回时保留现有文字草稿");
    await expect(userRow(page, edited)).toHaveCount(0);
    expect(world.inputs).toHaveLength(4);
    await page.screenshot({ path: testInfo.outputPath("narrow-draft-preserved.png") });
  } finally { await context.close(); await world.cleanup(); }
});

test("其他 Owner 的未开始队列阻止撤回；处理队列后停止运行并回到首条之前", async ({ browser }) => {
  const world = await startWorld();
  const contexts = await Promise.all([browser.newContext({ serviceWorkers: "block" }), browser.newContext({ serviceWorkers: "block" })]);
  try {
    await world.cli("project", "add", world.project);
    await world.host(); await world.online();
    await Promise.all(contexts.map(context => prepareContext(context, world)));
    const [page, peer] = await Promise.all(contexts.map(context => context.newPage()));
    const wire = await observeWire(page, world); const other = await observeWire(peer, world);
    await pairPage(page, world, wire); await pairPage(peer, world, other);
    await startLiveSession(page, wire, A);
    await selectSession(sessionRows(desktopNavigation(peer), "online"));
    await expect(userRow(peer, A)).toBeVisible();
    await composer(page).fill("fixture-hold 撤回前仍在运行");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect.poll(() => typeof world.inputs[1]?.release).toBe("function");
    const queuedText = "其他 Owner 保留的排队消息";
    await composer(peer).fill(queuedText);
    await peer.getByRole("button", { name: "发送消息", exact: true }).click();
    const queue = peer.getByRole("region", { name: "排队的消息" });
    await expect(queue.getByText(queuedText)).toBeVisible();
    const rejected = await openWithdrawal(page, A);
    await rejected.getByRole("button", { name: "撤回编辑", exact: true }).click();
    await expect.poll(() => wire.received.map(inner).some(frame => frame?.type === "action_error"
      && frame.action === "session_message_withdraw" && frame.error === "session_withdraw_queue_not_empty")).toBe(true);
    expect(world.inputs[1].outputClosed).toBe(false);
    await expect(queue.getByText(queuedText)).toBeVisible();
    await expect(rejected).not.toBeVisible();
    await page.getByRole("button", { name: "关闭操作提示", exact: true }).click();
    await queue.getByRole("button", { name: /撤回编辑/ }).click();
    await expect(composer(peer)).toHaveValue(queuedText);
    await expect(queue.getByText(queuedText)).toHaveCount(0);

    await withdraw(page, wire, A);
    await expect.poll(() => world.inputs[1].outputClosed).toBe(true);
    await expect(composer(page)).toHaveValue(A);
    await expect(composer(peer)).toHaveValue(queuedText);
    await expect(page.locator(".pwa-user-row")).toHaveCount(0);
    await expect(peer.locator(".pwa-user-row")).toHaveCount(0);
    expect(world.inputs).toHaveLength(2);
  } finally { await Promise.all(contexts.map(context => context.close())); await world.cleanup(); }
});

test("窄屏复用本人的有效附件，已有附件草稿不混配，其他 Owner 需手动补选", async ({ browser }, testInfo) => {
  const world = await startWorld();
  const contexts = await Promise.all([browser.newContext({ serviceWorkers: "block" }), browser.newContext({ serviceWorkers: "block" })]);
  try {
    await world.cli("project", "add", world.project);
    await world.host(); await world.online();
    await Promise.all(contexts.map(context => prepareContext(context, world)));
    const [page, peer] = await Promise.all(contexts.map(context => context.newPage()));
    const wire = await observeWire(page, world); const other = await observeWire(peer, world);
    await pairPage(page, world, wire); await pairPage(peer, world, other);
    await startLiveSession(page, wire, A);
    await selectSession(sessionRows(desktopNavigation(peer), "online"));
    await expect(composer(peer)).toBeEditable();
    await page.setViewportSize({ width: 390, height: 844 });
    const attachmentName = "withdraw-attachment.png";
    await pickFile(page, attachmentName, await userRow(page, A).screenshot());
    await sendRound(page, wire, B);
    const preview = await userRow(page, B).locator(".pwa-attachment-card img").getAttribute("src");
    expect(preview).toMatch(/^data:image\/jpeg;base64,/);
    const offset = wire.sent.length;
    await withdraw(page, wire, B);
    const tile = page.locator(".pwa-composer .pwa-attachment-tile-image");
    await expect(tile).toHaveAttribute("src", preview!);
    await expect.poll(() => tile.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    expect(JSON.stringify(withdrawn(wire).at(-1)?.draft)).not.toContain('"preview"');
    await expect(composer(page)).toHaveValue(B);
    await expect(composer(page)).toBeFocused();
    await expect(page.getByRole("button", { name: `移除 ${attachmentName}`, exact: true })).toBeVisible();
    expect(withdrawn(wire).at(-1)?.draft).toMatchObject({ attachments_unavailable: false,
      attachments: { items: [expect.objectContaining({ file_name: attachmentName })] } });
    await page.screenshot({ path: testInfo.outputPath("narrow-reused-attachment.png") });

    const second = "撤回验证：复用附件后再次发送";
    await sendRound(page, wire, second);
    expect(wire.sent.slice(offset).map(frame => resourceFrame(frame) ?? inner(frame)).filter(frame => frame?.type === "attachment_begin" || frame?.type === "file_open")).toEqual([]);
    await expect(userRow(page, second).locator(".pwa-attachment-card img")).toHaveAttribute("src", preview!);
    const draftName = "unrelated-draft.txt";
    await pickFile(page, draftName, "keep this unsent local file\n");
    await withdraw(page, wire, second);
    await expect(composer(page)).toHaveValue("");
    await expect(page.getByRole("button", { name: `移除 ${draftName}`, exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: `移除 ${attachmentName}`, exact: true })).toHaveCount(0);
    const third = "撤回验证：跨 Owner 的附件消息";
    await sendRound(page, wire, third);
    await fillComposer(page, "来源页面私有草稿");
    await expect(composer(page)).toHaveValue("来源页面私有草稿");
    await expect(userRow(peer, third)).toBeVisible();
    await peer.setViewportSize({ width: 390, height: 844 });
    await withdraw(peer, other, third, async () => {
      await expect(composer(page)).toHaveValue("来源页面私有草稿");
    });
    await expect(composer(peer)).toHaveValue(third);
    await expect(composer(peer)).toBeFocused();
    await expect(composer(page)).toHaveValue("来源页面私有草稿");
    await expect(peer.getByText("已回到这条消息发送前。原消息的附件无法恢复，如需使用请重新选择。", { exact: true })).toBeVisible();
    const unavailableDraft = withdrawn(other).at(-1)?.draft;
    expect(unavailableDraft).toEqual({ attachments_unavailable: true });
    expect(JSON.stringify(unavailableDraft)).not.toContain(world.project);
    await expect(peer.locator(".pwa-composer .pwa-attachment-tile")).toHaveCount(0);
    expect(world.inputs).toHaveLength(4);
    await peer.screenshot({ path: testInfo.outputPath("narrow-reselect-attachment.png") });
  } finally { await Promise.all(contexts.map(context => context.close())); await world.cleanup(); }
});

test("400 KiB 合法正文复用已加载投影回填，不受主动推送正文预算限制", async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext({ serviceWorkers: "block" });
  try {
    await world.cli("project", "add", world.project);
    await world.host(); await world.online(); await prepareContext(context, world);
    const page = await context.newPage();
    const wire = await observeWire(page, world);
    await pairPage(page, world, wire);
    await startLiveSession(page, wire, A);
    const text = "W18-LARGE-".repeat(40 * 1024);
    expect(Buffer.byteLength(text)).toBe(400 * 1024);
    await composer(page).fill(text);
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect.poll(() => world.inputs.some((input: { text: string }) => input.text.includes("W18-LARGE-"))).toBe(true);
    await expect(userRow(page, text).getByRole("button", { name: "撤回编辑", exact: true })).toBeVisible();
    await expect(page.locator(".pwa-composer-send")).toBeDisabled();
    const before = world.inputs.length;
    await withdraw(page, wire, text);
    await expect.poll(async () => (await composer(page).inputValue()) === text).toBe(true);
    await expect(userRow(page, text)).toHaveCount(0);
    await expect(userRow(page, A)).toBeVisible();
    const terminal = withdrawn(wire).at(-1);
    expect(terminal?.draft).toEqual({ attachments_unavailable: false });
    expect(JSON.stringify(terminal).length).toBeLessThan(4096);
    expect(world.inputs).toHaveLength(before);
  } finally { await context.close(); await world.cleanup(); }
});
