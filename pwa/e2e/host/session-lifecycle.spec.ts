import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "playwright/test";
import type { SlotSummary } from "@pi-air/protocol/control";
import {
  composer, desktopNavigation, initFixtureRepository, inner, observeWire, pairPage, prepareContext, reply, resourceFrame,
  selectSession, sendMessage, sessionRows, startLiveSession, startWorld, submitFirstMessage, test,
} from "./fixture";

const TREE = "air-lifecycle";
const FIRST = "工作树原会话";
const BUSY = "fixture-hold 工作树下一会话";
const FOLLOWUP = "只发送一次的原会话续写";
const FILE_NAME = "lifecycle-notes.md";
const FILE_LABEL = "本次记录";
const FILE_BODY = "工作树停机历史读取的原件内容";

test("真实 Host：同树交接，停机可读原件，忙时保留草稿且空闲后只投递一次", async ({ browser }) => {
  const world = await startWorld({ modelReply: ({ messages }) => JSON.stringify(messages.at(-1)?.content ?? "").includes(FIRST)
    ? `local fixture\n\n[${FILE_LABEL}](${FILE_NAME})` : "local fixture" });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
  try {
    const git = initFixtureRepository(world);
    writeFileSync(join(world.project, FILE_NAME), `# 工作树记录\n\n${FILE_BODY}\n`);
    git("add", FILE_NAME);
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "Add lifecycle notes");
    await world.cli("project", "add", world.project);
    const host = await world.host(); await world.online();
    await prepareContext(context, world);
    const page = await context.newPage();
    const wire = await observeWire(page, world);
    await pairPage(page, world, wire);
    const nav = desktopNavigation(page);
    const picker = page.getByTestId("chat-target-worktree");
    const timeline = page.locator(".pwa-message-list");
    const sent = (type: string) => wire.sent.map(inner).filter(frame => frame?.type === type);
    const received = (type: string) => wire.received.map(inner).filter(frame => frame?.type === type);
    const slots = (): Promise<SlotSummary[]> => world.cli("ps");
    const slotById = async (id: string) => (await slots()).find(slot => slot.slot_id === id);
    const row = (liveness: "online" | "stopped", title: string) => sessionRows(nav, liveness).filter({
      has: page.getByRole("button", { name: title, exact: true }),
    });

    await picker.click();
    await page.getByRole("menuitem", { name: "新建工作树" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: "工作树名称" }).fill(TREE);
    await dialog.getByRole("button", { name: "创建并选中", exact: true }).click();
    await expect(picker).toHaveText(TREE);
    await startLiveSession(page, wire, FIRST);
    const [first] = await slots();
    const worktreeId = first.workspace?.worktree_id;
    expect(worktreeId).toBeTruthy();

    // 标为「使用中」的树仍能选择；只有实际首发才由 Host 回收空闲旧实例。
    await nav.getByTestId("chat-new").click();
    await picker.click();
    const occupied = page.getByRole("menuitem").filter({ hasText: TREE }).filter({ hasText: "使用中" });
    await expect(occupied).toBeEnabled();
    await occupied.click();
    await expect(picker).toHaveText(TREE);
    expect(sent("start_slot")).toHaveLength(1);
    expect(await slotById(first.slot_id)).toMatchObject({ runtime_instance_id: first.runtime_instance_id });
    await submitFirstMessage(page, BUSY);
    await expect.poll(() => typeof world.inputs[1]?.release).toBe("function");
    const second = (await slots()).find(slot => slot.slot_id !== first.slot_id)!;
    expect(second).toMatchObject({ workspace: { worktree_id: worktreeId } });
    expect(second.session_id).not.toBe(first.session_id);
    expect(await slotById(first.slot_id)).toMatchObject({ state: "stopped", session_id: first.session_id });
    expect((await world.cli("status")).active_workers).toBe(1);
    expect(sent("start_slot").map(frame => frame?.worktree_id)).toEqual([worktreeId, worktreeId]);

    await selectSession(row("stopped", FIRST));
    const link = timeline.locator("button.pwa-file-reference").filter({ hasText: FILE_LABEL });
    await expect(link).toBeVisible();
    expect(sent("session_resource")).toHaveLength(0);
    await link.click();
    const reader = page.locator(".pwa-file-reader");
    await expect(reader).toContainText(FILE_BODY);
    const resourceRequests = wire.sent.filter(frame => ["file_reference_open", "file_digest", "read"].includes(String(resourceFrame(frame)?.type)));
    expect(resourceRequests.map(frame => [frame.purpose, inner(frame)?.slot_id, inner(frame)?.session_id, resourceFrame(frame)?.type])).toEqual([
      ["control", first.slot_id, first.session_id, "file_reference_open"],
      ["control", first.slot_id, first.session_id, "file_digest"],
      ["control", first.slot_id, first.session_id, "read"],
    ]);
    expect(sent("resume_slot")).toHaveLength(0);
    expect(sent("session_hello")).toHaveLength(2);
    expect(await slotById(second.slot_id)).toMatchObject({ runtime_instance_id: second.runtime_instance_id });
    const liveSecond = row("online", BUSY);
    await expect(nav.getByTestId("chat-session-row").first().locator(".pwa-chat-session-select")).toHaveAccessibleName(BUSY);
    await selectSession(liveSecond);
    await expect(reader).toHaveCount(0);
    await expect(timeline).toContainText(BUSY);
    await expect(timeline).not.toContainText(FIRST);
    const returnToFirst = async () => {
      const beforeReturn = wire.sent.length;
      await selectSession(row("stopped", FIRST));
      await expect(link).toBeVisible();
      // 缓存里的链接会先显示。只认这次切回 A 的回执，避免让工作树交接与历史核验争用 Host。
      await expect.poll(() => {
        const requests = wire.sent.slice(beforeReturn).map(inner);
        const history = requests.find(frame => frame?.type === "read_session_history" && frame.slot_id === first.slot_id
          && frame.session_id === first.session_id);
        const launch = requests.find(frame => frame?.type === "inspect_project_launch" && frame.project_id === first.project_id);
        return [history, launch].every(request => request && received(`${request.type}_result`).some(frame =>
          frame?.in_reply_to === request.request_id && frame?.target_channel_id === request.channel_id && frame?.status === "ok"));
      }).toBe(true);
    };
    await returnToFirst();
    expect(sent("session_hello")).toHaveLength(2);
    expect(sent("resume_slot")).toHaveLength(0);

    // 占用失败后内容留在 A 的气泡；B 后台结束也不自动补发。
    await composer(page).fill(FOLLOWUP);
    await expect(sendMessage(page)).toBeEnabled();
    await sendMessage(page).click();
    await expect.poll(() => received("resume_slot_result")).toEqual([
      expect.objectContaining({ status: "error", error: expect.objectContaining({ code: "slot_active" }) }),
    ]);
    const retry = timeline.getByRole("button", { name: "重试发送", exact: true });
    await expect(composer(page)).toHaveValue("");
    await expect(timeline.locator(".pwa-pending")).toContainText(FOLLOWUP);
    await expect(retry).toBeEnabled();
    expect(sent("user_message").map(frame => frame?.text)).toEqual([FIRST, BUSY]);
    expect((await world.cli("status")).active_workers).toBe(1);
    world.inputs[1].release?.();
    await expect.poll(() => received("timeline_event").some(frame => {
      const event = frame?.event as { session_id?: string; kind?: string } | undefined;
      return event?.session_id === second.session_id && event.kind === "run_end";
    })).toBe(true);
    const unseen = liveSecond.getByRole("img", { name: "运行已结束，尚未查看", exact: true });
    await expect(unseen).toBeVisible();
    await selectSession(liveSecond);
    await expect(reply(page)).toBeVisible();
    await expect(unseen).toHaveCount(0);
    await expect(composer(page)).toHaveValue("");
    await returnToFirst();
    await expect(composer(page)).toHaveValue("");
    await expect(timeline.locator(".pwa-pending")).toContainText(FOLLOWUP);
    expect(sent("session_hello")).toHaveLength(2);
    expect(sent("resume_slot")).toHaveLength(1);
    expect(sent("user_message")).toHaveLength(2);

    await retry.click();
    await expect(reply(page)).toHaveCount(2);
    const resumed = (await slotById(first.slot_id))!;
    expect(resumed).toMatchObject({ session_id: first.session_id, workspace: { worktree_id: worktreeId } });
    expect(resumed.runtime_instance_id).not.toBe(first.runtime_instance_id);
    expect(await slotById(second.slot_id)).toMatchObject({ state: "stopped", session_id: second.session_id });
    await expect(nav.getByTestId("chat-session-row").first().locator(".pwa-chat-session-select")).toHaveAccessibleName(BUSY);
    expect(sent("resume_slot").map(frame => [frame?.slot_id, frame?.session_id])).toEqual([
      [first.slot_id, first.session_id], [first.slot_id, first.session_id],
    ]);
    expect(sent("user_message")).toMatchObject([
      { session_id: first.session_id, text: FIRST }, { session_id: second.session_id, text: BUSY }, { session_id: first.session_id, text: FOLLOWUP },
    ]);
    expect(sent("start_slot")).toHaveLength(2);
    expect(sent("stop_slot")).toHaveLength(0);
    expect(world.inputs).toHaveLength(3);

    // 服务正常重启只接回 A；因交接收回的 B 保持停机，两边都不重放消息。
    await host.stop();
    await world.host(); await world.online();
    await expect.poll(() => slotById(first.slot_id)).toMatchObject({ state: "ready", session_id: first.session_id });
    expect((await slotById(first.slot_id))?.runtime_instance_id).not.toBe(resumed.runtime_instance_id);
    expect(await slotById(second.slot_id)).toMatchObject({ state: "stopped", session_id: second.session_id });
    expect((await world.cli("status")).active_workers).toBe(1);
    await expect(reply(page)).toHaveCount(2);
    expect(sent("resume_slot")).toHaveLength(2);
    expect(sent("user_message")).toHaveLength(3);
    expect(world.inputs).toHaveLength(3);
  } finally { await context.close(); await world.cleanup(); }
});
