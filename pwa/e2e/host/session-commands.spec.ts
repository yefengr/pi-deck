import { expect, test } from "playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { desktopNavigation, inner, observeWire, pairPage, prepareContext, selectSession, sessionRows, startEmptyLiveSession, startWorld } from "./fixture";

const SKILL_NAME = "deck-a1-browser";
const SKILL_BODY = "Only the native model input should contain this skill body.";
const COMPACT_INSTRUCTIONS = "fixture-hold 只保留已经确认的决定";

function seedCommands(world: Awaited<ReturnType<typeof startWorld>>) {
  const directory = join(world.agentDir, "skills", SKILL_NAME);
  mkdirSync(directory, { recursive: true });
  const skillFile = join(directory, "SKILL.md");
  writeFileSync(skillFile, `---\nname: ${SKILL_NAME}\ndescription: Isolated command discovery fixture\n---\n\n${SKILL_BODY}\n`);
  const settings = join(world.agentDir, "settings.json");
  writeFileSync(settings, JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf8")),
    compaction: { enabled: false, keepRecentTokens: 32 } }));
  return skillFile;
}

test("真实 Host：Skill 补全与历史投影，自定义压缩保留草稿直到完成", async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext({ serviceWorkers: "block" });
  try {
    const skillFile = seedCommands(world);
    await world.cli("project", "add", world.project);
    await world.host();
    await world.online();
    await prepareContext(context, world);
    const page = await context.newPage();
    const wire = await observeWire(page, world);
    await pairPage(page, world, wire);
    const inputBaseline = await startEmptyLiveSession(page, world, wire);
    const nav = desktopNavigation(page);
    const composer = page.getByPlaceholder("向 Pi 发送消息…");
    const send = page.getByRole("button", { name: "发送消息", exact: true });
    const timeline = page.locator(".pwa-message-list");
    const received = () => wire.received.map(inner);
    await expect.poll(() => received().some((frame) => frame?.type === "commands_list")).toBe(true);

    // 空会话无法压缩，服务端拒绝不能丢掉指令，也不能把它当普通消息。
    const cannotCompact = "/compact 不应丢失的草稿";
    await composer.fill(cannotCompact);
    await send.click();
    await expect.poll(() => received().some((frame) => frame?.type === "action_error" && frame.action === "session_compact")).toBe(true);
    await expect(composer).toHaveValue(cannotCompact);
    expect(world.inputs).toHaveLength(inputBaseline);

    await composer.fill("");
    await composer.pressSequentially("/skill:deck-a1");
    const command = page.getByRole("region", { name: "Pi 命令", exact: true }).getByRole("button", { name: `/skill:${SKILL_NAME}`, exact: true });
    await expect(command).toBeVisible();
    await expect(command).toContainText("Isolated command discovery fixture");
    await page.getByRole("button", { name: `查看 ${SKILL_NAME} 的完整描述` }).click();
    const detail = page.getByRole("dialog", { name: SKILL_NAME });
    await expect(detail).toContainText("Isolated command discovery fixture");
    await detail.getByRole("button", { name: "使用技能" }).click();
    await expect(composer).toHaveValue(`/skill:${SKILL_NAME} `);
    const draftSkill = page.locator(".pwa-draft-reference");
    await expect(draftSkill).toHaveText(SKILL_NAME);
    await draftSkill.click();
    await expect(detail).toContainText("Isolated command discovery fixture");
    await page.keyboard.press("Escape");
    await expect(draftSkill).toBeFocused();
    expect(world.inputs).toHaveLength(inputBaseline);
    await send.click();
    await expect(draftSkill).toHaveCount(0);
    await expect(timeline.getByText("local fixture", { exact: true })).toBeVisible();
    expect(world.inputs[inputBaseline].text).toContain(SKILL_BODY);
    expect(world.inputs[inputBaseline].text).toContain(skillFile);
    await expect.poll(() => received().some(frame => frame?.type === "timeline_event" && (frame.event as { skill_ref?: boolean })?.skill_ref === true)).toBe(true);
    expect(JSON.stringify(received())).not.toContain(SKILL_BODY);
    const reference = timeline.getByRole("button", { name: `查看 ${SKILL_NAME} 的完整描述` });
    await expect(reference).toBeVisible();
    await reference.click();
    await expect(detail).toContainText("Isolated command discovery fixture");
    await expect(detail.getByRole("button", { name: "使用技能" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(reference).toBeFocused();
    expect(JSON.stringify(received())).not.toContain(skillFile);

    const endCount = () => received().filter((frame) => frame?.type === "timeline_event" && (frame.event as { kind?: string })?.kind === "run_end").length;
    // 空启动命令不产生模型轮次，首个 run_end 必须来自上面的 Skill。
    await expect.poll(endCount).toBe(1);
    await nav.getByTestId("chat-new").click();
    await selectSession(sessionRows(nav, "online"));
    await expect(reference).toBeVisible();
    expect(JSON.stringify(received())).not.toContain(skillFile);

    // 保留足够的会话历史，使 SDK 的手动压缩真正调用摘要模型。
    for (let index = 0; index < 2; index++) {
      const before = endCount();
      await composer.fill(`历史样本 ${index}: ${"保留最近上下文 ".repeat(100)}`);
      await send.click();
      await expect.poll(endCount).toBeGreaterThan(before);
      // 收到 run_end 时，发送长消息后的输入框可能仍在收起。等页面完成本轮更新再填写下一条。
      await expect(timeline.getByText("local fixture", { exact: true })).toHaveCount(index + 2);
      await expect(page.locator(".pwa-chat-footer[data-own-send]")).toHaveCount(0);
      await expect(composer).toHaveValue("");
    }
    const draft = `/compact ${COMPACT_INSTRUCTIONS}`;
    await composer.fill(draft);
    await send.click();
    const summaryInputs = () => world.inputs.filter((input: { text: string; release?: () => void }) => input.text.includes(`Additional focus: ${COMPACT_INSTRUCTIONS}`));
    await expect.poll(() => typeof summaryInputs()[0]?.release).toBe("function");
    await expect(composer).toHaveValue(draft);
    await expect.poll(() => {
      // SDK 在轮内切分时会分别请求历史摘要和当前轮前缀摘要，两者都可能被门闩挡住。
      for (const summary of summaryInputs()) summary.release?.();
      return received().some((frame) => frame?.type === "action_ok" && frame.action === "session_compact" && frame.phase === "completed");
    }).toBe(true);
    await expect(composer).toHaveValue("");
  } finally {
    await context.close();
    await world.cleanup();
  }
});
