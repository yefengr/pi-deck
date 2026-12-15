import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "playwright/test";
import { composer, desktopNavigation, inner, observeWire, pairPage, prepareContext, selectSession, sessionRows, startWorld, submitFirstMessage } from "./fixture";

// 只模拟扩展的退出时机；握手、授权、主轮中断与后台状态均通过真实 Worker。
const extension = `import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
export default function (pi) {
  const mark = name => join(process.env.PI_CODING_AGENT_DIR, name);
  const state = active => pi.events.emit('pi:background:state', { source: 'fixture', active });
  pi.on('agent_start', () => state(true));
  pi.events.on('pi:background:stop', async () => {
    if (existsSync(mark('first-stop'))) {
      writeFileSync(mark('background-stop'), 'requested');
      const deadline = Date.now() + 15000;
      while (!existsSync(mark('release-background')) && Date.now() < deadline) await setTimeout(25);
      state(false);
    } else writeFileSync(mark('first-stop'), 'requested');
  });
}`;

test("独立配对端首段回复前停止，重连可单停尚未退出的后台，受理后按钮立即可点", async ({ browser }) => {
  const world = await startWorld();
  const contexts = await Promise.all([browser.newContext({ serviceWorkers: "block" }), browser.newContext({ serviceWorkers: "block" })]);
  const release = () => writeFileSync(join(world.agentDir, "release-background"), "done");
  try {
    await world.cli("project", "add", world.project);
    writeFileSync(join(world.agentDir, "extensions", "background.ts"), extension);
    await world.host(); await world.online();
    await Promise.all(contexts.map(context => prepareContext(context, world)));
    const [sender, peer] = await Promise.all(contexts.map(context => context.newPage()));
    const wire = await observeWire(sender, world);
    const other = await observeWire(peer, world);
    await pairPage(sender, world, wire);
    await pairPage(peer, world, other);
    await submitFirstMessage(sender, "fixture-hold 工作中");
    await expect.poll(() => typeof world.inputs[0]?.release).toBe("function");
    await selectSession(sessionRows(desktopNavigation(peer), "online"));
    const stop = peer.getByRole("button", { name: "停止当前任务", exact: true });
    const cancels = () => other.sent.map(inner).filter(frame => frame?.type === "cancel");
    const ready = () => other.received.map(inner).filter(frame => frame?.type === "session_ready");
    await stop.click();
    expect(ready()[0]?.group_id).toBeTruthy();
    expect(cancels()[0]?.group_id).toBe(ready()[0]?.group_id);
    await expect.poll(() => world.inputs[0].outputClosed).toBe(true);
    await expect.poll(() => other.received.map(inner).some(frame => frame?.type === "execution_state" && !frame.group_id && frame.background_active)).toBe(true);
    other.disconnect();
    await expect.poll(() => ready().length).toBeGreaterThan(1);
    expect(ready().at(-1)?.background_active).toBe(true);
    expect(cancels()).toHaveLength(1);
    await composer(peer).fill("保留草稿");
    await expect(peer.locator(".pwa-composer-send")).toBeEnabled();
    await composer(peer).fill("");
    await stop.click();
    await expect.poll(() => existsSync(join(world.agentDir, "background-stop"))).toBe(true);
    await expect(stop).toBeEnabled();
    expect(cancels()).toHaveLength(2);
    expect(cancels()[1]).not.toHaveProperty("group_id");
    release();
    for (const page of [sender, peer]) await expect(page.locator(".pwa-composer-send")).toBeDisabled();
    expect(world.inputs).toHaveLength(1);
  } finally {
    release();
    await Promise.all(contexts.map(context => context.close()));
    await world.cleanup();
  }
});
