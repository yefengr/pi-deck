import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "playwright/test";
import { parseTimelineEventV2, parseTimelinePartialV2 } from "@pi-deck/protocol/session";
import { composer, inner, observeWire, pairPage, prepareContext, startLiveSession, startWorld } from "./fixture";

const WAKE_MARKER = "fixture-model-switch-notification";
const FIRST_PATH = "first.txt";
const SECOND_PATH = "second.txt";

const extension = `import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
export default pi => {
  const mark = name => join(process.env.PI_CODING_AGENT_DIR, name);
  let held = false;
  pi.registerCommand('fixture-notification', { handler: async () => {
    pi.sendMessage({ customType: 'fixture-notification', content: '${WAKE_MARKER}', display: false }, { triggerTurn: true });
  } });
  pi.on('message_end', async event => {
    if (held || event.message.role !== 'assistant' || !event.message.content.some(part =>
      part.type === 'toolCall' && part.arguments?.path === '${FIRST_PATH}')) return;
    held = true;
    writeFileSync(mark('model-switch-entered'), 'ready');
    const deadline = Date.now() + 15000;
    while (!existsSync(mark('model-switch-release')) && Date.now() < deadline) await setTimeout(20);
    if (!existsSync(mark('model-switch-release'))) throw new Error('isolated model-switch fixture timed out');
  });
  pi.on('tool_call', async event => {
    if (event.toolName === 'read' && event.input.path === '${SECOND_PATH}') await setTimeout(180);
  });
};`;

for (const width of [1280, 390]) {
  test(`通知唤起后输出中切模型：工具正常收尾且过程组保持稳定（${width}px）`, async ({ browser }, testInfo) => {
    const world = await startWorld({ modelToolCall: body => {
      if (!JSON.stringify(body.messages).includes(WAKE_MARKER)) return;
      const results = body.messages?.filter(message => message.role === "tool").length ?? 0;
      if (results < 2) return { name: "read", args: { path: results === 0 ? FIRST_PATH : SECOND_PATH } };
    } });
    const height = width === 390 ? 844 : 900;
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: width === 390,
      isMobile: width === 390, serviceWorkers: "block", reducedMotion: "no-preference",
      recordVideo: { dir: testInfo.outputDir, size: { width, height } } });
    const release = () => writeFileSync(join(world.agentDir, "model-switch-release"), "continue");
    try {
      writeFileSync(join(world.project, FIRST_PATH), "First isolated tool result.\n");
      writeFileSync(join(world.project, SECOND_PATH), "Second isolated tool result.\n");
      writeFileSync(join(world.agentDir, "extensions", "model-switch.ts"), extension);
      await world.cli("project", "add", world.project);
      await world.host(); await world.online();
      await prepareContext(context, world);
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", error => pageErrors.push(error.message));
      let pendingModelChange: (() => void) | undefined;
      const wire = await observeWire(page, world, {
        deliverOutbound: (route, deliver) => {
          if (inner(route)?.type === "model_set") pendingModelChange = deliver;
          else deliver();
        },
      });
      await pairPage(page, world, wire);
      await startLiveSession(page, wire);
      const offset = wire.received.length;
      const sentOffset = wire.sent.length;
      const sentSince = () => wire.sent.slice(sentOffset).map(inner);
      const events = () => wire.received.slice(offset).map(inner).filter(frame => frame?.type === "timeline_event")
        .map(frame => parseTimelineEventV2(frame!.event));
      const partials = () => wire.received.slice(offset).map(inner).filter(frame => frame?.type === "timeline_partial")
        .map(frame => parseTimelinePartialV2(frame));

      await composer(page).fill("/fixture-notification");
      await page.locator(".pwa-composer-send").click();
      await expect.poll(() => existsSync(join(world.agentDir, "model-switch-entered"))).toBe(true);
      await expect.poll(() => partials().some(partial => partial.kind === "tool")).toBe(true);
      const prepared = partials().find(partial => partial.kind === "tool");
      if (prepared?.kind !== "tool" || !("tool_ref" in prepared)) throw new Error("expected current tool summary identity");
      const firstRef = prepared.tool_ref;
      await page.screenshot({ path: testInfo.outputPath("before-model-switch.png") });

      const model = page.getByRole("button", { name: /^模型与思考设置/ });
      await model.click();
      await page.getByRole("button", { name: /^切换模型/ }).click();
      await page.getByRole("button", { name: /synthetic-2/ }).click();
      await expect.poll(() => pendingModelChange).toBeDefined();
      await expect(page.getByRole("button", { name: /^切换模型.*Synthetic 1/ })).toBeVisible();
      await expect(page.locator(".pwa-composer-model-options")).toHaveCount(0);
      const pending = page.locator(".pwa-operation-model-pending");
      await expect(model.locator(".pwa-operation-model-pending")).toBeVisible();
      await expect(pending).toHaveCount(1);
      const configurationToast = page.locator(".pwa-operation-notification").filter({ hasText: /模型已切换|正在更新模型与思考级别/ });
      await expect(configurationToast).toHaveCount(0);
      expect(sentSince().filter(frame => frame?.type === "model_set")).toHaveLength(0);
      pendingModelChange!();
      pendingModelChange = undefined;
      const writes = sentSince().filter(frame => frame?.type === "model_set");
      expect(writes).toEqual([expect.objectContaining({ provider: "fixture", model_id: "synthetic-2" })]);
      await expect.poll(() => wire.received.slice(offset).map(inner).find(frame => frame?.in_reply_to === writes[0]?.id)).toMatchObject({
        type: "action_ok", action: "model_set", model: { provider: "fixture", id: "synthetic-2" },
        available_thinking_levels: ["off"], thinking_level: "off",
      });
      await expect(pending).toHaveCount(0);
      await expect(configurationToast).toHaveCount(0);
      expect(sentSince().filter(frame => frame && ["cancel", "thinking_set"].includes(String(frame.type)))).toHaveLength(0);
      await page.keyboard.press("Escape");
      release();
      await expect.poll(() => events().filter(event => event.kind === "tool").length).toBe(2);
      await expect.poll(() => events().some(event => event.kind === "run_end")).toBe(true);
      const tools = events().filter(event => event.kind === "tool");
      expect(tools[0]).toMatchObject({ status: "complete", tool_ref: firstRef });
      for (const tool of tools) {
        expect(tool.status).toBe("complete");
        if (!("tool_ref" in tool)) throw new Error("expected current formal tool identity");
        expect(partials().some(partial => partial.kind === "tool" && "tool_ref" in partial &&
          partial.tool_ref.call_entry_id === tool.tool_ref.call_entry_id && partial.tool_call_id === tool.tool_call_id)).toBe(true);
      }
      expect(new Set(tools.map(tool => tool.event_id)).size).toBe(2);
      const group = page.locator("button.pwa-process-head");
      await expect(group).toHaveCount(1);
      await expect(group.locator(".pwa-process-summary")).toBeVisible();
      await expect(group.locator(".pwa-spin")).toHaveCount(0);
      await expect(page.locator('.pwa-process-group[data-viewport-live="true"]')).toHaveCount(0);
      await expect(page.locator(".pwa-turn-meta")).toHaveCount(2);
      const stable = await group.evaluate(node => new Promise<{ labels: string[]; maxShift: number; frames: number }>(resolve => {
        const labels = new Set<string>();
        const positions: number[] = [];
        const until = performance.now() + 1500;
        const sample = () => {
          labels.add(node.textContent ?? "");
          positions.push(node.getBoundingClientRect().top);
          if (performance.now() < until) requestAnimationFrame(sample);
          else resolve({ labels: [...labels], maxShift: Math.max(...positions) - Math.min(...positions), frames: positions.length });
        };
        sample();
      }));
      expect(stable.frames).toBeGreaterThan(20);
      expect(stable.labels).toHaveLength(1);
      expect(stable.maxShift).toBeLessThanOrEqual(1);
      await page.screenshot({ path: testInfo.outputPath("after-model-switch.png") });
      await testInfo.attach("stable-head-samples", { body: JSON.stringify(stable), contentType: "application/json" });
      await group.click();
      await expect(page.locator(".pwa-tool-card")).toHaveCount(2);
      for (const [path, output] of [[FIRST_PATH, "First isolated tool result."], [SECOND_PATH, "Second isolated tool result."]]) {
        const card = page.locator(".pwa-tool-card").filter({ hasText: path });
        await expect(card).toHaveAttribute("data-tool-status", "complete");
        await card.getByRole("button").click();
        const reader = page.getByRole(width === 390 ? "dialog" : "region", { name: path });
        await expect(reader).toContainText(output);
        await reader.getByRole("button", { name: "关闭工具详情", exact: true }).press("Escape");
        await expect(reader).toHaveCount(0);
      }
      expect(pageErrors).toEqual([]);

      // 核验实际原生记录顺序，避免只在浏览器里模拟设置事件。
      const native = readFileSync(world.state().slots[0].sessionPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
      const markerAt = native.findIndex(entry => entry.id === firstRef.call_entry_id);
      const assistantAt = native.findIndex((entry, index) => index > markerAt && entry.type === "message" && entry.message.role === "assistant");
      expect(markerAt).toBeGreaterThan(0);
      expect(assistantAt).toBeGreaterThan(markerAt);
      expect(native.slice(markerAt + 1, assistantAt).some(entry => entry.type === "model_change" && entry.modelId === "synthetic-2")).toBe(true);
      const assistants = native.slice(assistantAt).filter(entry => entry.type === "message" && entry.message.role === "assistant");
      expect(assistants).toHaveLength(3);
      expect(assistants[0].message.model).toBe("synthetic-1");
      expect(assistants.slice(1).every(entry => entry.message.model === "synthetic-2")).toBe(true);
    } finally {
      release();
      await context.close();
      await world.cleanup();
    }
  });
}
