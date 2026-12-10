import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "playwright/test";
import { composer, firstMessageInput, inner, observeWire, pairPage, prepareContext, reply, startLiveSession, startWorld, submitFirstMessage } from "./fixture";

const DRAFT = "重载期间继续编辑的草稿";
const RELOAD_STARTED = "browser-reload-started";
const RELOAD_RELEASE = "browser-reload-release";
const skillCommand = "/skill:reload-proof";

const extension = `import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
export default function (pi) {
  pi.on('session_start', async (event) => {
    if (event.reason !== 'reload') return;
    const dir = process.env.PI_CODING_AGENT_DIR;
    writeFileSync(join(dir, '${RELOAD_STARTED}'), 'ready');
    const release = join(dir, '${RELOAD_RELEASE}');
    const deadline = Date.now() + 12_000;
    while (!existsSync(release) && Date.now() < deadline) await setTimeout(30);
    if (!existsSync(release)) throw new Error('fixture did not release reload');
  });
}`;

test("原地重载后发现新增 Skill，保留同一会话和期间编辑的草稿", async ({ browser }) => {
  const world = await startWorld();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
  try {
    await world.cli("project", "add", world.project);
    writeFileSync(join(world.agentDir, "extensions", "browser-reload.ts"), extension);
    await world.host();
    await world.online();
    await prepareContext(context, world);
    const page = await context.newPage();
    const wire = await observeWire(page, world);
    await pairPage(page, world, wire);
    const sent = (type: string) => wire.sent.map(inner).filter((frame) => frame?.type === type);
    await submitFirstMessage(page, "/reload");
    await expect(firstMessageInput(page)).toHaveValue("/reload");
    expect(sent("start_slot")).toHaveLength(0);
    expect((await world.cli("status")).active_workers).toBe(0);

    await startLiveSession(page, wire);
    const original = (await world.cli("ps"))[0];
    const firstRoundRequests = world.inputs.length;
    const watcher = await context.newPage();
    const watcherWire = await observeWire(watcher, world);
    await watcher.goto(`${world.baseURL}/app`);
    await expect(composer(watcher)).toBeEnabled();
    const observerReads = () => watcherWire.sent.map(inner).filter((frame) => frame?.type === "list_commands").length;
    await expect.poll(observerReads).toBeGreaterThan(0);
    const observerReadsBeforeReload = observerReads();
    await expect.poll(() => wire.received.map(inner).some((frame) => frame?.type === "commands_list")).toBe(true);
    const commandReads = sent("list_commands").length;
    const readyBeforeReload = wire.received.map(inner).filter((frame) => frame?.type === "session_ready").length;
    const skillDir = join(world.project, ".pi", "skills", "reload-proof");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: reload-proof\ndescription: A synthetic reload verification skill.\n---\n\n# Reload verification\n");

    const input = composer(page);
    await input.fill("/reload");
    await page.locator(".pwa-composer-send").click();
    await expect.poll(() => existsSync(join(world.agentDir, RELOAD_STARTED))).toBe(true);
    await expect.poll(() => wire.received.map(inner).some((frame) => frame?.type === "action_ok" && frame.action === "session_reload" && frame.phase === "accepted")).toBe(true);
    await expect(input).toBeEditable();
    await expect(input).toHaveValue("/reload");
    await input.fill(DRAFT);
    await expect(page.locator(".pwa-composer-send")).toBeDisabled();

    writeFileSync(join(world.agentDir, RELOAD_RELEASE), "continue");
    await expect(page.getByText("会话资源已重载", { exact: true })).toBeVisible();
    await expect(input).toHaveValue(DRAFT);
    await expect(reply(page)).toHaveCount(1);
    await expect.poll(() => sent("list_commands").length).toBeGreaterThan(commandReads);
    await expect.poll(observerReads).toBeGreaterThan(observerReadsBeforeReload);
    expect(sent("session_reload")).toHaveLength(1);
    expect(wire.received.map(inner).filter((frame) => frame?.type === "session_ready")).toHaveLength(readyBeforeReload);
    expect((await world.cli("ps"))[0]).toMatchObject({
      slot_id: original.slot_id, session_id: original.session_id, runtime_instance_id: original.runtime_instance_id,
    });
    expect(world.inputs).toHaveLength(firstRoundRequests);

    await page.getByRole("button", { name: "Pi 命令", exact: true }).click();
    await expect(page.getByRole("region", { name: "Pi 命令", exact: true }).getByRole("button", { name: skillCommand, exact: true })).toBeVisible();
  } finally {
    writeFileSync(join(world.agentDir, RELOAD_RELEASE), "cleanup");
    await context.close();
    await world.cleanup();
  }
});
