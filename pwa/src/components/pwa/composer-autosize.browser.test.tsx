import { useLayoutEffect, useState, type ComponentProps } from "react";
import { flushSync } from "react-dom";
import { afterEach, expect, test } from "vitest";
import { page } from "vitest/browser";
import { renderPwa } from "@/test/browser/render";
import { effectiveFooterHeight } from "@/lib/pwa/chat-footer-space";
import { captureOwnSendLayout, OwnSendTransition } from "@/lib/pwa/own-send-transition";
import { MessageComposer } from "./message-composer";
import { PwaMessageActions, PwaStatusError } from "./pwa-app-actions";
import { PwaAppShell } from "./pwa-app-shell";
import { PwaWorkspaceLayout } from "./pwa-workspace-layout";

const DRAFT = Array.from({ length: 10 }, (_, index) => `Draft line ${index + 1}`).join("\n");
const noop = () => {};

const navigation = {
  devices: [], endpoints: [], history: [],
  activeDeviceId: null, activeEndpointId: null, selectedHistoryId: null,
  snapshotReady: true,
  onPair: noop, onSettings: noop, onSelectDevice: noop, onSelectEndpoint: noop,
  onSelectHistory: noop, onRename: noop, onRemove: noop,
};
const settingsRoute = { open: false, origin: null, animate: false, change: 0 };
const composerProps: ComponentProps<typeof MessageComposer> = {
  enterSends: true, attachments: [], canAttach: true, sendingAttachments: false,
  isOnline: true, isWorking: false, stopping: false, draft: DRAFT,
  onDraftChange: noop, onSend: noop, onStop: noop, onAddFiles: noop,
  onRemoveAttachment: noop, onRetryAttachment: noop,
  commandModels: [], commandCurrentModel: null, commandCurrentModelFallback: null,
  commandThinking: "off", commandPendingAction: null,
  onNewSession: noop, onCompactSession: noop, onSetModel: noop,
  onSetThinking: noop, onCommandsOpen: noop,
};

let setNotice: (visible: boolean) => void = noop;

/** 使用真实工作区与输入组件，仅控制标题区下方浮动的局部错误卡片是否显示。 */
function Harness({ initialNotice = false, withActions = false }: { initialNotice?: boolean; withActions?: boolean }) {
  const [notice, set] = useState(initialNotice);
  useLayoutEffect(() => { setNotice = set; }, [set]);
  return <PwaAppShell runtimeNotice={null}>
    <PwaWorkspaceLayout
      navigation={navigation}
      titleBar={{ title: "Session", showTitle: true }}
      toast={notice ? <PwaStatusError message="Could not load earlier history." onDismiss={noop} /> : null}
      operationNotifications={null}
      settingsRoute={settingsRoute}
      onOpenSettings={noop}
      onSettingsBack={noop}
      renderSettings={() => null}
      overlays={null}
      closeBackgroundOverlay={(close) => close()}
    >
      <div className="pwa-message-list" role="log">
        {Array.from({ length: 12 }, (_, index) => <p key={index}>Message {index + 1}</p>)}
      </div>
      <div className="pwa-chat-footer">
        {withActions ? <PwaMessageActions show showLatest showRetry unreadOutput={2} onRetry={noop} onLatest={noop} /> : null}
        <MessageComposer {...composerProps} />
      </div>
    </PwaWorkspaceLayout>
  </PwaAppShell>;
}

const pixels = (value: string) => Math.round(Number.parseFloat(value));

/** 只记录输入区预算与随之变化的真实布局，便于失败时直接给出几何差异。 */
function geometry() {
  const main = document.querySelector<HTMLElement>(".pwa-main")!;
  const body = document.querySelector<HTMLElement>(".pwa-workspace-body")!;
  const list = document.querySelector<HTMLElement>(".pwa-message-list")!;
  const footer = document.querySelector<HTMLElement>(".pwa-chat-footer")!;
  const input = document.querySelector<HTMLTextAreaElement>(".pwa-composer-input")!;
  const mainBox = main.getBoundingClientRect();
  const listBox = list.getBoundingClientRect();
  const inputBox = input.getBoundingClientRect();
  const footerChrome = effectiveFooterHeight(footer) - inputBox.height;
  return {
    mainHeight: Math.round(mainBox.height),
    bodyHeight: Math.round(body.getBoundingClientRect().height),
    listTop: Math.round(listBox.top),
    listHeight: Math.round(listBox.height),
    listPaddingTop: pixels(getComputedStyle(list).paddingTop),
    inputHeight: Math.round(inputBox.height),
    inputMaxHeight: pixels(input.style.maxHeight),
    footerChrome: Math.round(footerChrome),
    space: Math.round(mainBox.bottom - listBox.top - footerChrome),
    budget: main.dataset.composerBudget ?? null,
    overflowY: input.style.overflowY,
  };
}

async function settleGeometry(frames = 4) {
  // 仅等待初始 ResizeObserver 与 rAF 合并的有限交接，不通过窗口缩放或重新输入制造测量。
  for (let frame = 0; frame < frames; frame += 1) await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

afterEach(async () => { await page.viewport(1280, 900); });

test("showing a notice switches the composer from six lines to the constrained budget and back", async () => {
  await page.viewport(390, 349);
  const screen = await renderPwa(<Harness />);
  try {
    await settleGeometry();
    const input = document.querySelector<HTMLTextAreaElement>(".pwa-composer-input")!;
    input.focus();
    const before = geometry();
    // 无提示时六行仍放得下：预算为空，输入区停在六行上限。
    expect(before.budget).toBe(null);
    expect(before.inputHeight).toBe(before.inputMaxHeight);

    flushSync(() => setNotice(true));
    // 局部错误浮在列表之上（ADR-20261105）：列表位置与工作区高度不变，只有顶部留白增加，预算必须随之收紧。
    await expect.poll(() => geometry(), { timeout: 3_000 }).toMatchObject({ budget: "constrained" });
    const constrained = geometry();
    expect(constrained).toMatchObject({ mainHeight: before.mainHeight, bodyHeight: before.bodyHeight, listTop: before.listTop });
    const errorHeight = Math.round(document.querySelector(".pwa-status-error")!.getBoundingClientRect().height);
    expect(constrained.listPaddingTop).toBe(8 + 8 + errorHeight);
    expect(constrained.inputMaxHeight).toBeLessThan(before.inputMaxHeight);
    expect(constrained.inputHeight).toBe(constrained.inputMaxHeight);
    expect(constrained.overflowY).toBe("auto");

    flushSync(() => setNotice(false));
    await expect.poll(() => geometry(), { timeout: 3_000 }).toMatchObject({ budget: null });
    const restored = geometry();
    expect(restored).toMatchObject({
      inputMaxHeight: before.inputMaxHeight,
      inputHeight: before.inputHeight,
      bodyHeight: before.bodyHeight,
      listHeight: before.listHeight,
    });
    expect(document.querySelector(".pwa-composer-input")).toBe(input);
    expect(input.value).toBe(DRAFT);
    expect(document.activeElement).toBe(input);
  } finally { await screen.unmount(); }
});

test.each([false, true])("inline panel height never squeezes a multiline draft or masked message-action space (own-send: %s)", async (ownSend) => {
  await page.viewport(390, 430);
  const screen = await renderPwa(<Harness withActions />);
  let transition: OwnSendTransition | null = null;
  let slot: HTMLElement | null = null;
  try {
    await settleGeometry();
    const input = document.querySelector<HTMLTextAreaElement>(".pwa-composer-input")!;
    const footer = input.closest<HTMLElement>(".pwa-chat-footer")!;
    const actions = footer.querySelector<HTMLElement>(".pwa-message-actions")!;
    const list = document.querySelector<HTMLDivElement>(".pwa-message-list")!;
    input.focus();
    const before = geometry();
    const actionsBox = actions.getBoundingClientRect();
    expect(before.budget).toBeNull();
    expect(before.inputHeight).toBe(before.inputMaxHeight);
    expect(actionsBox.height).toBeGreaterThan(0);

    // 使用约定插槽作为真实占位；不依赖并行任务的面板内容与打开状态机。
    slot = document.createElement("div");
    slot.className = "pwa-composer-grow pwa-composer-panel-slot";
    slot.style.cssText = "height:0;transition:none";
    slot.style.setProperty("display", "block", "important");
    input.closest(".pwa-composer-card")!.prepend(slot);
    if (ownSend) transition = new OwnSendTransition(captureOwnSendLayout(list));

    // 方案 A 的透明 + inert 掩蔽只改变交互，不删除 PwaMessageActions 的预算占位。
    actions.style.opacity = "0";
    actions.style.pointerEvents = "none";
    actions.inert = true;
    actions.setAttribute("aria-hidden", "true");
    for (const height of [80, 180, 40, 0]) {
      slot.style.height = `${height}px`;
      // 发送分支 footer 高度由时钟固定，通过正常视口通知触发 Autosize 的自然 chrome 预算读取。
      if (ownSend) window.dispatchEvent(new Event("resize"));
      await settleGeometry();
      expect(Math.round(input.getBoundingClientRect().height)).toBe(before.inputHeight);
      expect(pixels(input.style.maxHeight)).toBe(before.inputMaxHeight);
      expect(document.querySelector(".pwa-main")!.hasAttribute("data-composer-budget")).toBe(false);
      expect(actions.getBoundingClientRect().height).toBe(actionsBox.height);
      expect(actions.getBoundingClientRect().width).toBe(actionsBox.width);
      if (transition) expect(Math.round(transition.inputSize!.maximum)).toBe(before.inputMaxHeight);
    }
    expect(input.value).toBe(DRAFT);
    expect(document.activeElement).toBe(input);
    expect(footer.querySelector(".pwa-message-actions")).toBe(actions);
  } finally {
    slot?.remove();
    transition?.finish();
    await screen.unmount();
  }
});

test("removing an initial notice restores the composer height and budget of a notice-free mount", async () => {
  await page.viewport(390, 300);
  const baselineScreen = await renderPwa(<Harness />);
  let baseline: ReturnType<typeof geometry>;
  try {
    await settleGeometry();
    baseline = geometry();
    expect(baseline.budget).toBe("constrained");
  } finally { await baselineScreen.unmount(); }

  const screen = await renderPwa(<Harness initialNotice />);
  try {
    await settleGeometry();
    const input = document.querySelector<HTMLTextAreaElement>(".pwa-composer-input")!;
    input.focus();
    const noticed = geometry();
    expect(noticed.budget).toBe("constrained");
    expect(noticed.inputMaxHeight).toBeLessThan(baseline.inputMaxHeight);
    expect(noticed.inputHeight).toBe(noticed.inputMaxHeight);
    expect(noticed.overflowY).toBe("auto");

    flushSync(() => setNotice(false));
    await expect.poll(() => geometry().listTop, { timeout: 3_000 }).toBe(baseline.listTop);
    await expect.poll(() => geometry(), { timeout: 3_000 }).toMatchObject({ inputMaxHeight: baseline.inputMaxHeight });
    const restored = geometry();
    expect(restored).toMatchObject({
      inputHeight: baseline.inputHeight,
      bodyHeight: baseline.bodyHeight,
      mainHeight: baseline.mainHeight,
      budget: baseline.budget,
    });
    expect(restored.listHeight).toBeGreaterThan(0);
    expect(document.querySelector(".pwa-composer-input")).toBe(input);
    expect(input.value).toBe(DRAFT);
    expect(document.activeElement).toBe(input);
  } finally { await screen.unmount(); }
});
