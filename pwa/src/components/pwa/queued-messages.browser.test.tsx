import { useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { afterEach, expect, test, vi } from "vitest";
import { finishCssTransitions } from "@/test/browser/motion";
import { cdp, page, userEvent } from "vitest/browser";
import { renderPwa } from "@/test/browser/render";
import { setLanguagePreference } from "@/lib/i18n";
import { getLanguageState } from "@/lib/i18n/locale";
import { PwaUiProvider } from "./pwa-ui-provider";
import { PwaMessageActions } from "./pwa-app-actions";
import type { PeerChannel } from "@/lib/pi-deck/peer-channel";
import type { ServerFrame } from "@/lib/pi-deck/protocol-v2/frames";
import { QUEUED_INSERTION_CONFIRMATION_TIMEOUT_MS, TimelineRuntime, type TimelineRuntimeChange, type TimelineScope, type TimelineViewItem } from "@/lib/pwa/timeline-runtime";
import { MessageComposer } from "./message-composer";
import { QueuedMessagesPanel } from "./queued-messages-panel";
import { QueuedMessages, type QueuedMessageView } from "./queued-messages";
import type { UploadPresentation } from "./user-message";
import "@/app/queued-messages.css";

const imageData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
const queueScope: TimelineScope = { deviceId: "d", endpointId: "e", runtimeInstanceId: "r", sessionId: "s", leafId: "g", selfSenderRef: "owner", channelId: "c" };
type QueueFrame = Extract<ServerFrame, { type: "queued_message_state" }>;
const activeGroup = "active-turn";
const runtimeQueueItem: QueueFrame["items"][number] = { id: "computer-q", client_request_id: "q", text: "Timer queue item", sender_ref: "owner", editable: true, insertable: true, attachment_count: 0, created_at: 1 };
function runtimeSnapshot(items: QueueFrame["items"], revision = 1): QueueFrame {
  return { protocol_version: 2, type: "queued_message_state", session_id: "s", leaf_id: "g", snapshot_id: String(revision), chunk_index: 0, final: true, items };
}
function panelRuntime() {
  const runtime = new TimelineRuntime();
  runtime.setScope(queueScope);
  runtime.sendUser(runtimeQueueItem.text, undefined, { clientRequestId: "q", requestId: "send" });
  runtime.receive(runtimeSnapshot([runtimeQueueItem]));
  return runtime;
}
function QueuePanelHarness({ runtime, onSend, isOnline = true, renderedGroup = activeGroup, getGroup = () => renderedGroup }: {
  runtime: TimelineRuntime; onSend: () => boolean; isOnline?: boolean; renderedGroup?: string; getGroup?: () => string | undefined;
}) {
  const [items, setItems] = useState<TimelineViewItem[]>(() => runtime.pendingItems);
  const runtimeRef = useRef(runtime);
  const channelRef = useRef<PeerChannel | null>({ send: onSend } as unknown as PeerChannel);
  const applyChange = (change: TimelineRuntimeChange) => setItems(change.items);
  return <QueuedMessagesPanel items={items} isOnline={isOnline} insertionGroupId={renderedGroup} getInsertionGroupId={getGroup}
    runtimeRef={runtimeRef} channelRef={channelRef} applyChange={applyChange} onError={() => {}} />;
}

function queuedItem(overrides: Partial<QueuedMessageView> = {}): QueuedMessageView {
  return {
    id: "queued-1",
    text: "First queued message with a preview",
    status: "Waiting for the current task",
    canManage: true,
    ...overrides,
  };
}

function QueueComposerHarness({ items, scope, onLatest, onRetry, composerWidth, modelName, onCancel }: {
  items: QueuedMessageView[]; scope?: string; onLatest?: () => void; onRetry?: () => void; composerWidth?: number; modelName?: string; onCancel?: (id: string) => void;
}) {
  const [draft, setDraft] = useState("Keep the composer ready");
  const [queueVisible, setQueueVisible] = useState(false);
  return <div className={onLatest ? "pwa-chat-footer" : undefined} style={{ position: "fixed", right: 0, bottom: 0, left: 0, width: composerWidth }}>
    {onLatest && onRetry ? <PwaMessageActions show showLatest showRetry unreadOutput={0} onLatest={onLatest} onRetry={onRetry} inlinePanelActive={queueVisible} /> : null}
    <MessageComposer
      attachments={[]}
      canAttach
      sendingAttachments={false}
      isOnline
      isWorking={false}
      stopping={false}
      draft={draft}
      onDraftChange={setDraft}
      onSend={() => {}}
      onStop={() => {}}
      onAddFiles={() => {}}
      onRemoveAttachment={() => {}}
      onRetryAttachment={() => {}}
      commandModels={[]}
      commandCurrentModel={null}
      commandCurrentModelFallback={modelName ?? null}
      commandThinking="off"
      commandPendingAction={null}
      onCompactSession={() => {}}
      onSetModel={() => {}}
      onSetThinking={() => {}}
      onCommandsOpen={() => {}}
      menuScopeKey={scope}
      queuedDrawer={<QueuedMessages items={items} isOnline onActiveChange={onLatest ? setQueueVisible : undefined} onInsert={() => {}} onCancel={onCancel ?? (() => {})} onDismissNotice={() => {}} />}
    />
  </div>;
}

async function renderChangingQueueComposer() {
  let setItems!: (items: QueuedMessageView[]) => void;
  function Harness() {
    const [items, updateItems] = useState<QueuedMessageView[]>([]);
    useLayoutEffect(() => { setItems = updateItems; }, []);
    return <QueueComposerHarness items={items} modelName="GPT-6.2 Sol — A very long model display name" />;
  }
  const screen = await renderPwa(<Harness />);
  return { screen, update: (items: QueuedMessageView[]) => flushSync(() => setItems(items)) };
}

const queuePanel = () => document.querySelector<HTMLElement>(".pwa-queued-messages")!;

function seek(transition: CSSTransition, fraction: number) {
  transition.currentTime = Number(transition.effect!.getComputedTiming().endTime) * fraction;
}

function pauseQueueTransition(panel: HTMLElement, property: "transform" | "opacity", fraction: number) {
  const transition = panel.getAnimations().find((animation): animation is CSSTransition =>
    animation instanceof CSSTransition && animation.transitionProperty === property);
  expect(transition, `queue transition for ${property}`).toBeDefined();
  transition!.pause();
  seek(transition!, fraction);
  return transition!;
}

afterEach(async () => { await page.viewport(1280, 900); });

test("returns no queue markup for an empty queue", async () => {
  await renderPwa(<QueuedMessages items={[]} isOnline onInsert={() => {}} onCancel={() => {}} />);
  expect(document.querySelector(".pwa-queued-messages")).toBeNull();
  expect(document.querySelector(".pwa-queued-messages-toggle")).toBeNull();
});

test("keeps a local attachment upload outside the formal queue count, actions and commit until handoff", async () => {
  await page.viewport(390, 844);
  const runtime = panelRuntime();
  const runtimeRef = { current: runtime };
  const send = vi.fn(() => true);
  const channelRef = { current: { send } as unknown as PeerChannel };
  const onCommit = vi.fn();
  const onRemove = vi.fn();
  const onRetry = vi.fn();
  const upload: UploadPresentation = {
    clientRequestId: "upload", text: "Local file message", onRemove, onRetry, disabled: false,
    tiles: [
      { id: "uploading", fileName: "uploading.txt", byteLength: 4, status: "uploading", receivedBytes: 2 },
      { id: "retry", fileName: "retry.txt", byteLength: 4, status: "failed" },
      { id: "ready", fileName: "ready.txt", byteLength: 4, status: "complete" },
    ],
  };
  const view = (items: TimelineViewItem[], current = upload) => <QueuedMessagesPanel items={items} upload={current}
    isOnline insertionGroupId={activeGroup} getInsertionGroupId={() => activeGroup} runtimeRef={runtimeRef} channelRef={channelRef} applyChange={() => {}} onError={() => {}} onCommit={onCommit} />;
  const screen = await renderPwa(view([]));
  const update = (items: TimelineViewItem[], current = upload) => screen.rerender(<PwaUiProvider><div className="pwa-root">{view(items, current)}</div></PwaUiProvider>);
  try {
    const onlyLocal = screen.getByRole("button", { name: "Local message with attachments", exact: true });
    await expect.element(onlyLocal).toHaveAttribute("aria-expanded", "true");
    expect(onlyLocal.element().textContent).toBe("");
    expect(onCommit.mock.lastCall?.[0]).toEqual(new Set());
    const localRow = document.querySelector(".pwa-queued-message-upload")!;
    await expect.element(screen.getByText("Not yet queued")).toBeVisible();
    await expect.element(screen.getByRole("progressbar", { name: "Upload progress for uploading.txt" })).toHaveAttribute("aria-valuenow", "50");
    await expect.element(screen.getByRole("button", { name: /Insert into conversation|Edit queued message/ })).not.toBeInTheDocument();

    const before = runtime.pendingItems;
    await update(before);
    await expect.element(screen.getByRole("button", { name: "1 queued message; 1 local message with attachments" })).toBeVisible();
    expect(document.querySelectorAll(".pwa-queued-message-index")).toHaveLength(0);
    expect(onCommit.mock.lastCall?.[0]).toEqual(new Set(before.map(item => item.id)));
    await screen.getByRole("button", { name: "Retry retry.txt" }).click();
    await screen.getByRole("button", { name: "Remove ready.txt" }).click();
    expect(onRetry).toHaveBeenCalledExactlyOnceWith("retry");
    expect(onRemove).toHaveBeenCalledExactlyOnceWith("ready");
    expect(send).not.toHaveBeenCalled();
    const insert = screen.getByRole("button", { name: /Insert into conversation.*Timer queue item/ });
    await expect.element(insert).toBeEnabled();

    await update(before, { ...upload, disabled: true });
    await expect.element(screen.getByRole("button", { name: "Remove ready.txt" })).toBeDisabled();
    const handoff = { ...runtimeQueueItem, id: "computer-upload", client_request_id: upload.clientRequestId, text: upload.text };
    runtime.sendUser(handoff.text, undefined, { clientRequestId: upload.clientRequestId, requestId: "handoff" }, { queueExpected: true });
    const official = runtime.receive(runtimeSnapshot([runtimeQueueItem, handoff], 2)).items;
    await update(official);
    await expect.element(screen.getByRole("button", { name: "2 queued messages" })).toBeVisible();
    expect([...document.querySelectorAll(".pwa-queued-message-index")].map(node => node.textContent)).toEqual(["1", "2"]);
    expect(document.querySelector('.pwa-queued-message[title="Local file message"]')).toBe(localRow);
    expect(localRow.querySelector(".pwa-attachment-tiles")).toBeNull();
    expect(onCommit.mock.lastCall?.[0]).toEqual(new Set(runtime.pendingItems.map(item => item.id)));
    await insert.click();
    expect(send).toHaveBeenCalledOnce();
  } finally { await screen.unmount(); }
});

test("renders parent-supplied status, previews, actions, and disabled states", async () => {
  const onInsert = vi.fn();
  const onCancel = vi.fn();
  const items = [
    queuedItem({ images: [{ data: imageData, mime: "image/png" }] }),
    queuedItem({ id: "queued-busy", text: "Busy queued message", status: "Applying change", busy: true }),
    queuedItem({ id: "queued-read-only", text: "Read-only queued message", status: "Held by another user", canManage: false }),
  ];
  const screen = await renderPwa(<QueuedMessages items={items} isOnline onInsert={onInsert} onCancel={onCancel} />);
  const insert = screen.getByRole("button", { name: "Insert into conversation — queued message 1: First queued message with a preview" });
  const cancel = screen.getByRole("button", { name: "Edit queued message 1: First queued message with a preview" });

  await expect.element(screen.getByRole("button", { name: "3 queued messages" })).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByRole("region", { name: "Queued messages" })).toBeVisible();
  await expect.element(screen.getByText("Waiting for the current task")).toBeVisible();
  expect(document.querySelector(".pwa-queued-message-status svg")).toBeNull();
  await expect.element(screen.getByText("First queued message with a preview")).toBeVisible();
  const image = screen.getByRole("img", { name: "Queued message 1 image 1" });
  expect(image.element().getAttribute("src")).toBe(`data:image/png;base64,${imageData}`);

  await insert.click();
  await cancel.click();
  insert.element().focus();
  await userEvent.keyboard("{Enter}");
  expect(onInsert).toHaveBeenCalledWith("queued-1");
  expect(onInsert).toHaveBeenCalledTimes(2);
  expect(onCancel).toHaveBeenCalledWith("queued-1");
  // 正在处理或电脑未授权操作的条目不显示按钮。
  const rows = [...document.querySelectorAll<HTMLElement>(".pwa-queued-message")];
  expect(rows.map((row) => row.querySelectorAll(".pwa-queued-message-actions button").length)).toEqual([2, 0, 0]);
  expect(rows.map((row) => row.querySelector(".pwa-queued-message-index")?.textContent)).toEqual(["1", "2", "3"]);
  await screen.unmount();

  const offline = await renderPwa(<QueuedMessages items={[queuedItem({ text: "Offline queued message" })]} isOnline={false} onInsert={onInsert} onCancel={onCancel} />);
  await expect.element(offline.getByRole("button", { name: "1 queued message" })).toHaveAttribute("aria-expanded", "true");
  await expect.element(offline.getByRole("button", { name: "Insert into conversation — queued message 1: Offline queued message" })).toBeDisabled();
  await expect.element(offline.getByRole("button", { name: "Edit queued message 1: Offline queued message" })).toBeDisabled();
  expect(document.querySelector(".pwa-queued-message-index")).toBeNull();
});

test("only authoritative insertable items show the insert action; both remain withdrawable", async () => {
  const runtime = panelRuntime();
  runtime.receive(runtimeSnapshot([runtimeQueueItem, { ...runtimeQueueItem, id: "extension", client_request_id: undefined,
    sender_ref: "other", text: "/ReviewNow", insertable: false }], 2));
  const onSend = vi.fn(() => true);
  const screen = await renderPwa(<QueuePanelHarness runtime={runtime} onSend={onSend} />);
  await expect.element(screen.getByRole("button", { name: /Insert into conversation.*Timer queue item/ })).toBeEnabled();
  await expect.element(screen.getByRole("button", { name: /Edit queued message.*Timer queue item/ })).toBeEnabled();
  await expect.element(screen.getByRole("button", { name: /Insert into conversation.*ReviewNow/ })).not.toBeInTheDocument();
  await screen.getByRole("button", { name: /Edit queued message.*ReviewNow/ }).click();
  expect(onSend).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "queued_message_clear", target_id: "extension" }));
});

test("never redirects a click on the rendered group to a newer execution group", async () => {
  const runtime = panelRuntime();
  const onSend = vi.fn(() => true);
  let currentGroup = "new-turn";
  const screen = await renderPwa(<QueuePanelHarness runtime={runtime} onSend={onSend} getGroup={() => currentGroup} />);
  const insert = screen.getByRole("button", { name: /Insert into conversation/ });
  await insert.click();
  expect(onSend).not.toHaveBeenCalled();
  currentGroup = activeGroup;
  await insert.click();
  expect(onSend).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "queued_message_steer", target_id: "computer-q", group_id: activeGroup }));
});

test("queue panel shows a peer's attachment count without needing private descriptors", async () => {
  const runtime = new TimelineRuntime();
  runtime.setScope(queueScope);
  runtime.receive(runtimeSnapshot([{ ...runtimeQueueItem, client_request_id: undefined, sender_ref: "other",
    text: "Original queue text", attachment_count: 2, insertable: false }]));
  const screen = await renderPwa(<QueuePanelHarness runtime={runtime} onSend={() => true} />);
  const count = document.querySelector<HTMLElement>(".pwa-queued-message-attachments")!;
  await expect.element(screen.getByText("2 attachments")).toBeInTheDocument();
  expect(count.title).toBe("2 attachments");
  expect(count.querySelector(".lucide-paperclip")).not.toBeNull();
  // 抽屉一行放不下附件卡片，文件名不在排队行里展开。
  expect(document.querySelector(".pwa-queued-messages .pwa-attachment-cards")).toBeNull();
  expect(screen.container.textContent).not.toContain("queued-notes.txt");
  await expect.element(screen.getByRole("button", { name: /^Edit queued message/ })).toBeEnabled();
  await screen.unmount();
});

test("uses a scheduled timeout for an insertion notice and never resends a waiting row on dismissal", async () => {
  const runtime = panelRuntime();
  const onSend = vi.fn(() => true);
  const screen = await renderPwa(<QueuePanelHarness runtime={runtime} onSend={onSend} />);
  vi.useFakeTimers();
  try {
    const insert = screen.getByRole("button", { name: /Insert into conversation/ });
    expect(document.querySelector(".pwa-queued-message-status .lucide-clock")).not.toBeNull();
    insert.element().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await expect.element(screen.getByText("Inserting…", { exact: true })).toBeVisible();
    expect(document.querySelector(".pwa-queued-message-status .lucide-clock")).toBeNull();
    expect(document.querySelector(".pwa-queued-message-status[data-pending] .pwa-spin")).not.toBeNull();
    expect(onSend).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(QUEUED_INSERTION_CONFIRMATION_TIMEOUT_MS);
    await Promise.resolve();
    await Promise.resolve();
    await expect.element(screen.getByText("Unconfirmed", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("May still be processed; dismissing won't withdraw it.", { exact: true })).toBeVisible();
    expect(document.querySelector(".pwa-queued-message-status .lucide-circle-alert")).not.toBeNull();
    // 未确认只保留关闭提示，不再显示插入与撤回。
    await expect.element(insert).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: /Edit queued message/ })).not.toBeInTheDocument();
    const dismiss = screen.getByRole("button", { name: /Dismiss notice/ });
    await expect.element(dismiss).toBeEnabled();
    await dismiss.click();
    expect(onSend).toHaveBeenCalledTimes(1);
    await expect.element(dismiss).not.toBeInTheDocument();
    await expect.element(screen.getByText(runtimeQueueItem.text, { exact: true })).toBeVisible();
    await expect.element(insert).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: /Edit queued message/ })).not.toBeInTheDocument();
  } finally {
    vi.useRealTimers();
    await screen.unmount();
  }
});

test("expires an already overdue insertion when the panel mounts", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(0));
  const runtime = panelRuntime();
  runtime.actOnQueued("q", "insert", activeGroup);
  vi.setSystemTime(new Date(QUEUED_INSERTION_CONFIRMATION_TIMEOUT_MS));
  const screen = await renderPwa(<QueuePanelHarness runtime={runtime} onSend={() => true} />);
  try {
    await expect.element(screen.getByText("Unconfirmed", { exact: true })).toBeVisible();
  } finally {
    vi.useRealTimers();
    await screen.unmount();
  }
});

test("dismisses an unconfirmed insertion offline without sending", async () => {
  const runtime = panelRuntime();
  runtime.actOnQueued("q", "insert", activeGroup);
  runtime.markDisconnected();
  const onSend = vi.fn(() => true);
  const screen = await renderPwa(<QueuePanelHarness runtime={runtime} onSend={onSend} isOnline={false} />);
  try {
    await expect.element(screen.getByText("Unconfirmed", { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /Insert into conversation/ })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: /Edit queued message/ })).not.toBeInTheDocument();
    const dismiss = screen.getByRole("button", { name: /Dismiss notice/ });
    await expect.element(dismiss).toBeEnabled();
    await dismiss.click();
    expect(onSend).not.toHaveBeenCalled();
    // 抽屉清空后先滑回卡片背后（drawer-out）再移除，离开期间 inert、对读屏隐藏。
    expect(document.querySelector(".pwa-queued-messages")?.getAttribute("data-presence")).toBe("leaving");
    await expect.poll(() => document.querySelector(".pwa-queued-messages")).toBeNull();
  } finally {
    await screen.unmount();
  }
});

test.each([[1280, 900], [390, 844], [390, 500]])("keeps a scrolling queue above the Composer at %ix%i", async (width, height) => {
  await page.viewport(width, height);
  const items = Array.from({ length: 8 }, (_, index) => queuedItem({
    id: `queued-${index + 1}`,
    text: `Queued message ${index + 1}: ${"long preview text ".repeat(10)}`,
    status: index === 0 ? "Unconfirmed" : "Queued",
    ...(index === 0 ? { notice: "May still be processed; dismissing won't withdraw it.", attention: true, dismissible: true, canManage: false } : { waiting: true }),
  }));
  const screen = await renderPwa(<QueueComposerHarness items={items} />);
  try {
    await finishCssTransitions();
    const region = screen.getByRole("region", { name: "Queued messages" }).element() as HTMLElement;
    expect(parseFloat(region.style.getPropertyValue("--pwa-queued-available-height"))).toBeGreaterThan(0);
    // 所有条目都在固定最大高度的列表内滚动，不挤压输入区。
    const list = document.querySelector<HTMLElement>(".pwa-queued-message-list")!;
    const composer = document.querySelector<HTMLElement>(".pwa-composer-card")!;
    const textarea = screen.getByRole("textbox").element();
    const insert = screen.getByRole("button", { name: /Insert into conversation — queued message 2:/ }).element();
    const cancel = screen.getByRole("button", { name: /Edit queued message 2:/ }).element();
    const dismiss = screen.getByRole("button", { name: /Dismiss notice — queued message 1:/ }).element();
    const composerBefore = composer.getBoundingClientRect();
    const textareaBox = textarea.getBoundingClientRect();

    expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
    // 抽屉内容区上限 min(236px, 30dvh)：折叠态完整可见，展开后在抽屉内滚动。
    expect(list.getBoundingClientRect().height).toBeLessThanOrEqual(Math.min(236, height * 0.3) + 1);
    expect(textareaBox.height).toBeGreaterThanOrEqual(44);
    expect(textareaBox.top).toBeGreaterThanOrEqual(0);
    expect(textareaBox.bottom).toBeLessThanOrEqual(height);
    expect(insert.getBoundingClientRect().width).toBeGreaterThanOrEqual(44);
    expect(insert.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    expect(cancel.getBoundingClientRect().width).toBeGreaterThanOrEqual(44);
    expect(cancel.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    expect(dismiss.getBoundingClientRect().width).toBeGreaterThanOrEqual(44);
    expect(dismiss.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);

    list.scrollTop = list.scrollHeight;
    await expect.poll(() => list.scrollTop).toBeGreaterThan(0);
    const composerAfter = composer.getBoundingClientRect();
    expect(composerAfter.top).toBe(composerBefore.top);
    expect(composerAfter.bottom).toBe(composerBefore.bottom);

  } finally {
    await screen.unmount();
  }
});

test("hides an in-flight item from the waiting area while other-owner waiting items stay", async () => {
  const runtime = new TimelineRuntime();
  runtime.setScope(queueScope);
  runtime.sendUser("Local in flight", undefined, { clientRequestId: "q", requestId: "send" });
  runtime.receive(runtimeSnapshot([
    { ...runtimeQueueItem, text: "Local in flight" },
    { id: "peer", text: "Peer waiting", sender_ref: "other", editable: false, insertable: false, created_at: 2, attachment_count: 0 },
  ]));
  runtime.receive({ protocol_version: 2, type: "user_message_started", target_channel_id: "c", in_reply_to: "send", session_id: "s", leaf_id: "g",
    message: { id: "started", group_id: activeGroup, blocks: [{ type: "text", text: "Local in flight" }], origin: "pwa", sender_ref: "owner", delivery: "normal" } });
  runtime.receive(runtimeSnapshot([{ id: "peer", text: "Peer waiting", sender_ref: "other", editable: false,
    insertable: false, created_at: 2, attachment_count: 0 }], 2));
  const screen = await renderPwa(<QueuePanelHarness runtime={runtime} onSend={() => true} />);
  try {
    const panel = document.querySelector<HTMLElement>(".pwa-queued-messages")!;
    // 在途项交给对话区；电脑标记为只读的共享项仍是等待成员。
    expect(panel.textContent).not.toContain("Local in flight");
    expect(panel.querySelectorAll(".pwa-queued-message")).toHaveLength(1);
    await expect.element(screen.getByText("Peer waiting", { exact: true })).toBeVisible();
  } finally {
    await screen.unmount();
  }
});

test("keeps a single queued message on one compact row with icon actions", async () => {
  const screen = await renderPwa(<QueuedMessages items={[queuedItem({ waiting: true, text: `Single queued message ${"that keeps going ".repeat(12)}` })]} isOnline onInsert={() => {}} onCancel={() => {}} />);
  try {
    // 一条也默认展开。正文单行省略，插入与撤回都是 44px 图标按钮。
    await expect.element(screen.getByRole("button", { name: "1 queued message" })).toHaveAttribute("aria-expanded", "true");
    const row = document.querySelector<HTMLElement>(".pwa-queued-message")!;
    expect(row.getBoundingClientRect().height).toBeLessThanOrEqual(46);
    const text = row.querySelector<HTMLElement>(".pwa-queued-message-text")!;
    expect(getComputedStyle(text).whiteSpace).toBe("nowrap");
    expect(text.scrollWidth).toBeGreaterThan(text.clientWidth);
    const insert = screen.getByRole("button", { name: /^Insert into conversation/ }).element();
    const cancel = screen.getByRole("button", { name: /^Edit queued message/ }).element();
    for (const action of [insert, cancel]) {
      expect(action.textContent).toBe("");
      expect(action.getBoundingClientRect().width).toBeGreaterThanOrEqual(44);
      expect(action.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    }
    expect(cancel.getAttribute("data-variant")).not.toBe("outline");
    // 插入是「立即发送」，撤回编辑把内容放回输入框；排队中只显示时钟，文字仅供读屏，时钟与正文垂直居中。
    expect(insert.querySelector(".lucide-arrow-up")).not.toBeNull();
    expect(cancel.querySelector(".lucide-pencil")).not.toBeNull();
    const clock = row.querySelector<SVGElement>(".pwa-queued-message-status .lucide-clock")!;
    const middle = (rect: DOMRect) => rect.top + rect.height / 2;
    const statusFontSize = Math.round(Number.parseFloat(getComputedStyle(clock.parentElement!).fontSize));
    expect(Math.round(clock.getBoundingClientRect().width)).toBe(statusFontSize);
    expect(Math.abs(Math.round(middle(clock.getBoundingClientRect()) - middle(text.getBoundingClientRect())))).toBeLessThanOrEqual(1);
    expect(row.querySelector(".pwa-queued-message-status .pwa-sr-only")?.textContent).toBe("Waiting for the current task");
    expect(row.querySelector(".pwa-queued-message-index")).toBeNull();
  } finally {
    await screen.unmount();
  }
});

test("queued rows share one panel with dividers and keep the message text at the same height with or without an icon", async () => {
  const screen = await renderPwa(<QueuedMessages items={[queuedItem({ waiting: true }), queuedItem({ id: "queued-2", status: "Sending…", pending: true })]} isOnline onInsert={() => {}} onCancel={() => {}} />);
  try {
    const panel = document.querySelector<HTMLElement>(".pwa-queued-messages")!;
    const list = panel.querySelector<HTMLElement>(".pwa-queued-message-list")!;
    const rows = [...list.querySelectorAll<HTMLElement>(".pwa-queued-message")];
    // 外框与行间分隔都是发丝线：抽屉外框取 edge，行间分隔取更淡的 separator；分隔画在伪元素上，左右各缩进 12，不碰外框。
    const hairline = getComputedStyle(document.documentElement).getPropertyValue("--pwa-hairline").trim();
    expect(getComputedStyle(panel).borderTopWidth).toBe(hairline);
    expect(getComputedStyle(panel).borderTopLeftRadius).toBe("16px");
    expect(rows.map((row) => getComputedStyle(row).borderTopWidth)).toEqual(["0px", "0px"]);
    expect(rows.map((row) => getComputedStyle(row, "::before").borderTopWidth)).toEqual(["0px", hairline]);
    const divider = getComputedStyle(rows[1]!, "::before");
    expect([divider.left, divider.right]).toEqual(["12px", "12px"]);
    const probe = document.createElement("div");
    document.body.append(probe);
    const resolved = (token: string) => {
      probe.style.borderTop = `1px solid var(${token})`;
      return getComputedStyle(probe).borderTopColor;
    };
    const [separator, edge] = [resolved("--pwa-separator"), resolved("--pwa-edge")];
    probe.remove();
    expect(divider.borderTopColor).toBe(separator);
    expect(getComputedStyle(panel).borderTopColor).toBe(edge);
    expect(separator).not.toBe(edge);
    expect(rows.map((row) => getComputedStyle(row).borderRadius)).toEqual(["0px", "0px"]);
    const offsets = rows.map((row) => Math.round(row.querySelector<HTMLElement>(".pwa-queued-message-text")!.getBoundingClientRect().top - row.getBoundingClientRect().top));
    expect(Math.abs(offsets[0]! - offsets[1]!)).toBeLessThanOrEqual(1);
  } finally {
    await screen.unmount();
  }
});

test.each([
  { width: 390, composerWidth: undefined },
  { width: 1280, composerWidth: 420 },
  { width: 1280, composerWidth: undefined },
].flatMap((viewport) => [1, 99].flatMap((count) => ["standard", "xlarge"].map((textSize) => ({ ...viewport, count, textSize })))))
("shows the full $count count in a circular tool at $width/$composerWidth with $textSize text", async ({ width, composerWidth, count, textSize }) => {
  await page.viewport(width, 844);
  const language = getLanguageState().preference;
  const previousTextSize = document.documentElement.getAttribute("data-pwa-text-size");
  setLanguagePreference("zh");
  document.documentElement.dataset.pwaTextSize = textSize;
  const items = Array.from({ length: count }, (_, index) => queuedItem({ id: String(index), attention: index === 0 }));
  const screen = await renderPwa(<QueueComposerHarness items={items} composerWidth={composerWidth} modelName="GPT-6.2 Sol — A very long model display name" />);
  try {
    const toggle = screen.getByRole("button", { name: `排队 ${count} 条`, exact: true });
    const button = toggle.element();
    await expect.element(toggle).toHaveAccessibleDescription("有条目需要关注");
    expect(button.textContent).toBe(String(count));
    expect(button.querySelector("svg")).toBeNull();
    const range = document.createRange();
    range.selectNodeContents(button.querySelector('span[aria-hidden="true"]')!);
    const text = range.getBoundingClientRect();
    const box = button.getBoundingClientRect();
    const command = document.querySelector<HTMLButtonElement>(".pwa-composer-tools button[aria-expanded]")!;
    const visual = getComputedStyle(button, "::before");
    const commandVisual = getComputedStyle(command, "::before");
    expect(button.classList.contains("pwa-icon-button")).toBe(true);
    expect([box.width, box.height]).toEqual([44, 44]);
    const inset = matchMedia("(pointer: coarse)").matches ? 5 : 6;
    expect([visual.top, visual.right, visual.bottom, visual.left]).toEqual(Array(4).fill(`${inset}px`));
    expect(visual.borderRadius).toBe("50%");
    const add = document.querySelector<HTMLButtonElement>(".pwa-composer-tools button")!;
    const boundary = add.getBoundingClientRect().right;
    const middle = box.top + box.height / 2;
    expect(command.getBoundingClientRect().left).toBe(boundary);
    expect(document.elementFromPoint(boundary - 1, middle)?.closest("button")).toBe(add);
    expect(document.elementFromPoint(boundary + 1, middle)?.closest("button")).toBe(command);
    expect([visual.top, visual.right, visual.bottom, visual.left, visual.borderRadius, visual.backgroundColor]).toEqual([
      commandVisual.top, commandVisual.right, commandVisual.bottom, commandVisual.left, commandVisual.borderRadius, commandVisual.backgroundColor,
    ]);
    expect(text.width).toBeGreaterThan(0);
    // 完整字形在视觉圆内，不依赖按钮的 overflow 或省略号隐藏溢出。
    expect(text.left).toBeGreaterThanOrEqual(box.left + inset);
    expect(text.right).toBeLessThanOrEqual(box.right - inset);
    expect(text.top).toBeGreaterThanOrEqual(box.top + inset);
    expect(text.bottom).toBeLessThanOrEqual(box.bottom - inset);
    const model = document.querySelector<HTMLElement>(".pwa-composer-model-name")!;
    expect(model.scrollWidth).toBeGreaterThan(model.clientWidth);
    expect(box.right).toBeLessThan(model.getBoundingClientRect().left);
    const queueStyle = getComputedStyle(button);
    const modelStyle = getComputedStyle(model);
    expect(modelStyle.textOverflow).toBe("ellipsis");
    expect(modelStyle.fontFamily).toContain("monospace");
    expect(queueStyle.fontFamily).toContain("sans-serif");
    for (const property of ["fontSize", "fontWeight", "lineHeight", "color", "whiteSpace"] as const) {
      expect(queueStyle[property], property).toBe(modelStyle[property]);
    }
    expect(queueStyle.whiteSpace).toBe("nowrap");
    expect(queueStyle.fontVariantNumeric).toBe("tabular-nums");
    expect(queueStyle.fontSize).toBe(textSize === "xlarge" ? "15px" : "13px");
  } finally {
    await screen.unmount();
    setLanguagePreference(language);
    if (previousTextSize === null) delete document.documentElement.dataset.pwaTextSize;
    else document.documentElement.dataset.pwaTextSize = previousTextSize;
  }
});

test.each([[1280, 5], [390, 1], [390, 5]])("toggles %i-wide Composer queue with %i items via keyboard and click", async (width, count) => {
  await page.viewport(width, 844);
  const items = Array.from({ length: count }, (_, index) => queuedItem({ id: `queued-${index + 1}`, text: `Queued message ${index + 1}` }));
  items[0] = { ...items[0]!, attention: true, status: "Unconfirmed", notice: "May still be processed; dismissing won't withdraw it.", dismissible: true, canManage: false };
  const screen = await renderPwa(<QueueComposerHarness items={items} />);
  try {
    const toggle = screen.getByRole("button", { name: count === 1 ? "1 queued message" : `${count} queued messages` });
    const button = toggle.element() as HTMLButtonElement;
    const body = document.getElementById(button.getAttribute("aria-controls")!)!;
    const drawer = screen.getByRole("region", { name: "Queued messages" });
    expect(button.parentElement?.classList.contains("pwa-composer-footer")).toBe(true);
    expect(button.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    const send = screen.getByRole("button", { name: "Send message" }).element().getBoundingClientRect();
    expect(button.getBoundingClientRect().top).toBe(send.top);
    expect(button.getBoundingClientRect().right).toBeLessThan(send.left);
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    expect(body).toHaveProperty("inert", false);
    await expect.element(drawer).toBeVisible();
    expect(button.textContent).toBe(String(count));
    expect(button.querySelector("svg")).toBeNull();
    await expect.element(toggle).toHaveAccessibleDescription("Needs attention");

    await userEvent.tab();
    button.focus();
    await expect.element(toggle).toHaveFocus();
    const focusVisual = (target: Element) => {
      const style = getComputedStyle(target, "::after");
      expect([style.outlineStyle, style.outlineWidth, style.outlineOffset]).toEqual(["solid", "2px", "0px"]);
      return [style.top, style.right, style.bottom, style.left, style.borderRadius, style.outlineColor];
    };
    const visual = focusVisual(button);
    const command = screen.getByRole("button", { name: "Pi commands" }).element();
    command.focus();
    expect(visual).toEqual(focusVisual(command));
    button.focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await expect.element(drawer).not.toBeInTheDocument();
    await userEvent.keyboard("{Enter}");
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    await expect.element(drawer).toBeVisible();
    expect(body.querySelectorAll(".pwa-queued-message")).toHaveLength(count);
    expect(body.inert).toBe(false);
    await expect.element(screen.getByText("Unconfirmed", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("May still be processed; dismissing won't withdraw it.")).toBeVisible();
    expect(body.querySelector(".pwa-queued-message-status .lucide-circle-alert")).not.toBeNull();
    await userEvent.keyboard("[Space]");
    await expect.element(toggle).toHaveFocus();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    expect(body.inert).toBe(true);
    await expect.element(drawer).not.toBeInTheDocument();
    await expect.poll(() => body.hidden).toBe(true);
    await toggle.click();
    await expect.element(drawer).toBeVisible();
  } finally {
    await screen.unmount();
  }
});

test("queue count reuses slash and add hover and immediate press feedback without taking Composer focus", async () => {
  await cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });
  const screen = await renderPwa(<QueueComposerHarness items={[queuedItem()]} />);
  try {
    const toggle = screen.getByTestId("queued-messages-toggle");
    const button = toggle.element() as HTMLButtonElement;
    const command = screen.getByRole("button", { name: "Pi commands" }).element() as HTMLButtonElement;
    const add = document.querySelector<HTMLButtonElement>(".pwa-composer-tools button")!;
    const input = screen.getByRole("textbox").element() as HTMLTextAreaElement;
    await finishCssTransitions();
    const box = button.getBoundingClientRect().toJSON();
    const feedback = (target: HTMLElement) => {
      const circle = getComputedStyle(target, "::before");
      const content = getComputedStyle(target.querySelector(".mantine-ActionIcon-icon")!);
      return [circle.backgroundColor, circle.transform, content.transform, circle.transitionDuration];
    };
    const pressed: string[][] = [];
    for (const target of [command, add, button]) {
      const down = new PointerEvent("pointerdown", { bubbles: true, pointerId: 7, pointerType: "touch", isPrimary: true, button: 0 });
      target.dispatchEvent(down);
      // 图标按钮按下当场反馈，不再经过标签行的 100ms 延迟。
      expect(target.dataset.pwaPressed).toBe("true");
      await finishCssTransitions();
      pressed.push(feedback(target));
      expect(getComputedStyle(target).transform).toBe("none");
      window.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 7, pointerType: "touch", isPrimary: true }));
      expect(target.hasAttribute("data-pwa-pressed")).toBe(false);
      await finishCssTransitions();
    }
    expect(pressed[2]).toEqual(pressed[0]);
    expect(pressed[2]).toEqual(pressed[1]);
    expect(pressed[2]![1]).not.toBe("none");
    expect(button.getBoundingClientRect().toJSON()).toEqual(box);

    await userEvent.hover(command);
    await finishCssTransitions();
    const hover = getComputedStyle(command, "::before").backgroundColor;
    await userEvent.hover(button);
    await finishCssTransitions();
    expect(getComputedStyle(button, "::before").backgroundColor).toBe(hover);
    expect(hover).not.toBe("rgba(0, 0, 0, 0)");
    input.focus();
    await toggle.click();
    expect(document.activeElement).toBe(input);
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    expect(document.activeElement).toBe(input);
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    await userEvent.hover(input);
    await finishCssTransitions();
    // 展开同斜杠入口：离开悬停后仍透明，不增加常驻 selected 底。
    expect(getComputedStyle(button, "::before").backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(button.getBoundingClientRect().toJSON()).toEqual(box);
  } finally {
    await screen.unmount();
    await cdp().send("Emulation.setEmulatedMedia", { features: [] });
  }
});

test("overlaps the rounded queue panel behind the focused Composer without covering the last action", async () => {
  await page.viewport(390, 844);
  const onCancel = vi.fn();
  const screen = await renderPwa(<QueueComposerHarness items={[queuedItem({ waiting: true }), queuedItem({ id: "last" })]} onCancel={onCancel} />);
  try {
    await finishCssTransitions();
    const panel = queuePanel();
    const slot = panel.parentElement!;
    const card = document.querySelector<HTMLElement>(".pwa-composer-card")!;
    const input = screen.getByRole("textbox").element() as HTMLTextAreaElement;
    input.focus();
    expect(card.matches(":focus-within")).toBe(true);
    expect(card.nextElementSibling).toBe(slot);
    expect(slot.closest("form")).toBe(card.closest("form"));
    expect(getComputedStyle(slot).position).toBe("absolute");
    const drawer = panel.getBoundingClientRect();
    const surface = card.getBoundingClientRect();
    const radius = parseFloat(getComputedStyle(card).borderTopLeftRadius);
    expect(drawer.bottom - surface.top).toBeCloseTo(radius);
    expect(getComputedStyle(panel).borderRadius).toBe("16px");
    expect(Math.round(drawer.left - surface.left)).toBe(8);
    expect(Math.round(surface.right - drawer.right)).toBe(8);
    const action = screen.getByRole("button", { name: /Edit queued message 2:/ });
    const last = action.element().getBoundingClientRect();
    expect(last.bottom).toBeLessThan(surface.top);
    expect(action.element().contains(document.elementFromPoint(last.left + last.width / 2, last.top + last.height / 2))).toBe(true);
    const hit = document.elementFromPoint(surface.left + surface.width / 2, surface.top + 8);
    expect(hit?.closest(".pwa-composer-card")).toBe(card);
    await action.click();
    expect(onCancel).toHaveBeenCalledExactlyOnceWith("last");
  } finally {
    await screen.unmount();
  }
});

test.each([
  { width: 1280, motion: "no-preference", enterMs: 400 },
  { width: 390, motion: "reduce", enterMs: 120 },
])("queue entry fades in place at $width ($motion), keeps its last box on clear and then releases it", async ({ width, motion, enterMs }) => {
  await page.viewport(width, 844);
  await cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: motion }] });
  const { screen, update } = await renderChangingQueueComposer();
  const opacity = (element: HTMLElement) => Number(getComputedStyle(element).opacity);
  try {
    const actions = document.querySelector<HTMLElement>(".pwa-composer-actions")!;
    const emptyBox = actions.getBoundingClientRect().toJSON();
    const item = queuedItem();
    update([item]);
    const trigger = screen.getByTestId("queued-messages-toggle");
    const button = trigger.element() as HTMLButtonElement;
    expect(button.getAttribute("aria-description")).toBeNull();
    const enteredBox = button.getBoundingClientRect().toJSON();
    const enter = pauseQueueTransition(button, "opacity", 0);
    expect(enter.effect?.getComputedTiming().duration).toBe(enterMs);
    expect(opacity(button)).toBe(0);
    seek(enter, 0.5);
    expect(opacity(button)).toBeGreaterThan(0);
    expect(opacity(button)).toBeLessThan(1);
    expect(button.getBoundingClientRect().toJSON()).toEqual(enteredBox);
    expect(getComputedStyle(button).transform).toBe("none");
    enter.finish();

    update([item, queuedItem({ id: "attention", attention: true })]);
    expect(trigger.element()).toBe(button);
    expect(button.getAttribute("aria-label")).toBe("2 queued messages");
    expect(opacity(button)).toBe(1);
    expect(button.getAnimations()).toEqual([]);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    flushSync(() => button.click());
    expect(button.getAttribute("aria-expanded")).toBe("false");
    flushSync(() => button.click());
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(opacity(button)).toBe(1);
    expect(button.getAnimations()).toEqual([]);

    const command = screen.getByRole("button", { name: "Pi commands" }).element();
    const box = button.getBoundingClientRect();
    const occupiedBox = actions.getBoundingClientRect().toJSON();
    const hitsButton = () => button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    expect(occupiedBox).not.toEqual(emptyBox);
    expect(hitsButton()).toBe(true);
    button.focus();
    expect(document.activeElement).toBe(button);
    update([]);
    expect(trigger.element()).toBe(button);
    expect(button.inert).toBe(true);
    expect(button.getAttribute("aria-hidden")).toBe("true");
    expect(screen.getByRole("button", { name: "2 queued messages" }).query()).toBeNull();
    expect(document.activeElement).toBe(command);
    button.focus();
    expect(document.activeElement).toBe(command);
    expect(hitsButton()).toBe(false);
    const exit = pauseQueueTransition(button, "opacity", 0.5);
    expect(exit.effect?.getComputedTiming().duration).toBe(120);
    expect(opacity(button)).toBeGreaterThan(0);
    expect(opacity(button)).toBeLessThan(1);
    expect(getComputedStyle(button).transform).toBe("none");
    const visible = [...button.querySelectorAll('span[aria-hidden="true"]')].filter(part => part.getBoundingClientRect().width > 0);
    expect(visible.map(part => part.textContent)).toEqual(["2"]);
    expect(button.getAttribute("aria-label")).toBe("2 queued messages");
    expect(button.getAttribute("aria-description")).toBe("Needs attention");
    expect(button.querySelector("svg")).toBeNull();
    expect(button.getBoundingClientRect().toJSON()).toEqual(box.toJSON());
    expect(actions.getBoundingClientRect().toJSON()).toEqual(occupiedBox);
    exit.finish();
    await expect.element(trigger).not.toBeInTheDocument();
    expect(actions.getBoundingClientRect().toJSON()).toEqual(emptyBox);
  } finally {
    await screen.unmount();
    await cdp().send("Emulation.setEmulatedMedia", { features: [] });
  }
});

test("manual collapse lasts only for the current nonempty queue and does not steal input focus", async () => {
  const { screen, update } = await renderChangingQueueComposer();
  try {
    const input = screen.getByRole("textbox").element();
    input.focus();
    const first = queuedItem();
    const second = queuedItem({ id: "second", text: "Second message" });
    update([first]);
    const toggle = screen.getByTestId("queued-messages-toggle");
    const drawer = screen.getByRole("region", { name: "Queued messages" });
    await expect.element(drawer).toBeVisible();
    expect(document.activeElement).toBe(input);
    await toggle.click();
    update([first, second]);
    await expect.element(toggle).toHaveAccessibleName("2 queued messages");
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    update([second]);
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await expect.element(drawer).not.toBeInTheDocument();
    update([]);
    update([first]);
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    await expect.element(drawer.getByText(first.text)).toBeVisible();
    expect(document.activeElement).toBe(input);
  } finally { await screen.unmount(); }
});

test("a new queue reopens while the retiring entry reverses from its current opacity on the same node", async () => {
  await cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });
  const { screen, update } = await renderChangingQueueComposer();
  try {
    update([queuedItem()]);
    const trigger = screen.getByTestId("queued-messages-toggle");
    const button = trigger.element() as HTMLButtonElement;
    pauseQueueTransition(button, "opacity", 0.5).finish();
    expect(button.getAttribute("aria-expanded")).toBe("true");
    update([]);
    pauseQueueTransition(button, "opacity", 0.5);
    const opacity = () => Number(getComputedStyle(button).opacity);
    const fading = opacity();
    expect(fading).toBeGreaterThan(0);
    expect(fading).toBeLessThan(1);
    update([queuedItem({ id: "new-1" }), queuedItem({ id: "new-2" })]);
    expect(trigger.element()).toBe(button);
    expect(button.inert).toBe(false);
    expect(button.getAttribute("aria-hidden")).toBeNull();
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("button", { name: "2 queued messages" }).element()).toBe(button);
    const drawer = screen.getByRole("region", { name: "Queued messages" });
    expect(drawer.element()).toHaveProperty("inert", false);
    const reverse = pauseQueueTransition(button, "opacity", 0);
    expect(opacity()).toBeCloseTo(fading);
    seek(reverse, 0.5);
    expect(opacity()).toBeGreaterThan(fading);
    expect(opacity()).toBeLessThan(1);
    reverse.finish();
    await expect.poll(() => drawer.element().querySelectorAll(".pwa-queued-message").length).toBe(2);
    expect(trigger.element()).toBe(button);
    expect(opacity()).toBe(1);
  } finally {
    await screen.unmount();
    await cdp().send("Emulation.setEmulatedMedia", { features: [] });
  }
});

test("slides the entire queue panel in both directions and reverses an unfinished exit in place", async () => {
  await cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });
  const { screen, update } = await renderChangingQueueComposer();
  try {
    update([queuedItem()]);
    const toggle = screen.getByTestId("queued-messages-toggle").element() as HTMLButtonElement;
    const click = () => flushSync(() => toggle.click());
    const panel = queuePanel();
    const slot = panel.parentElement!;
    const { top: openTop, bottom: closedTop, height } = slot.getBoundingClientRect();
    const top = () => panel.getBoundingClientRect().top;
    const open = pauseQueueTransition(panel, "transform", 0);
    expect(top()).toBeCloseTo(closedTop);
    seek(open, 0.5);
    expect(top()).toBeGreaterThan(openTop + 2);
    expect(top()).toBeLessThan(closedTop - 2);
    expect(panel.getBoundingClientRect().height).toBe(height);
    expect(getComputedStyle(panel).opacity).toBe("1");
    open.finish();
    expect(top()).toBeCloseTo(openTop);

    click();
    pauseQueueTransition(panel, "transform", 0.35);
    const reversingTop = top();
    expect(reversingTop).toBeGreaterThan(openTop + 2);
    expect(reversingTop).toBeLessThan(closedTop - 2);
    expect(getComputedStyle(panel).opacity).toBe("1");
    expect(slot.getBoundingClientRect().height).toBe(height);
    expect(slot.inert).toBe(true);

    click();
    expect(queuePanel()).toBe(panel);
    const reverse = pauseQueueTransition(panel, "transform", 0);
    expect(top()).toBeCloseTo(reversingTop);
    seek(reverse, 0.5);
    expect(top()).toBeLessThan(reversingTop);
    expect(top()).toBeGreaterThan(openTop);
    reverse.finish();
    expect(top()).toBeCloseTo(openTop);
    expect(slot.inert).toBe(false);

    click();
    pauseQueueTransition(panel, "transform", 0.5).finish();
    expect(top()).toBeCloseTo(closedTop);
    await expect.poll(() => slot.hidden).toBe(true);
  } finally {
    await screen.unmount();
    await cdp().send("Emulation.setEmulatedMedia", { features: [] });
  }
});

test("only fades the queue panel with reduced motion", async () => {
  await cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  const { screen, update } = await renderChangingQueueComposer();
  try {
    update([queuedItem()]);
    const toggle = screen.getByTestId("queued-messages-toggle").element() as HTMLButtonElement;
    const panel = queuePanel();
    const slot = panel.parentElement!;
    const top = slot.getBoundingClientRect().top;
    const fadingIn = pauseQueueTransition(panel, "opacity", 0.5);
    expect(panel.getBoundingClientRect().top).toBeCloseTo(top);
    expect(Number(getComputedStyle(panel).opacity)).toBeGreaterThan(0);
    expect(Number(getComputedStyle(panel).opacity)).toBeLessThan(1);
    fadingIn.finish();
    flushSync(() => toggle.click());
    const fadingOut = pauseQueueTransition(panel, "opacity", 0.5);
    expect(panel.getBoundingClientRect().top).toBeCloseTo(top);
    expect(Number(getComputedStyle(panel).opacity)).toBeGreaterThan(0);
    expect(Number(getComputedStyle(panel).opacity)).toBeLessThan(1);
    fadingOut.finish();
    await expect.poll(() => slot.hidden).toBe(true);
  } finally {
    await screen.unmount();
    await cdp().send("Emulation.setEmulatedMedia", { features: [] });
  }
});
test("occluded message actions cannot intercept pointers or receive Tab focus until the queue closes", async () => {
  const onLatest = vi.fn();
  const onRetry = vi.fn();
  const items = [queuedItem(), queuedItem({ id: "second" }), queuedItem({ id: "third" })];
  const screen = await renderPwa(<QueueComposerHarness items={items} onLatest={onLatest} onRetry={onRetry} />);
  try {
    const toggle = screen.getByTestId("queued-messages-toggle");
    const latest = screen.getByRole("button", { name: "Latest" });
    await expect.element(latest).not.toBeInTheDocument();
    await toggle.click();
    await expect.element(latest).toBeVisible();
    const latestNode = latest.element() as HTMLButtonElement;
    const retryNode = screen.getByRole("button", { name: "Try again" }).element() as HTMLButtonElement;
    const hit = (button: HTMLElement) => {
      const { x, y, width, height } = button.getBoundingClientRect();
      return document.elementFromPoint(x + width / 2, y + height / 2);
    };
    await finishCssTransitions();
    expect(latestNode.contains(hit(latestNode))).toBe(true);
    expect(retryNode.contains(hit(retryNode))).toBe(true);
    await toggle.click();
    await finishCssTransitions();
    expect(hit(latestNode)?.closest(".pwa-queued-messages")).not.toBeNull();
    expect(hit(retryNode)?.closest(".pwa-queued-messages")).not.toBeNull();
    const input = screen.getByRole("textbox");
    (input.element() as HTMLTextAreaElement).focus();
    await userEvent.tab({ shift: true });
    expect(document.activeElement).not.toBe(latestNode);
    expect(document.activeElement).not.toBe(retryNode);
    expect(latestNode.closest<HTMLElement>(".pwa-message-actions")?.inert).toBe(true);
    await expect.element(latest).not.toBeInTheDocument();
    await toggle.click();
    await expect.element(latest).toBeVisible();
    await finishCssTransitions();
    await latest.click();
    expect(onLatest).toHaveBeenCalledOnce();
    expect(onRetry).not.toHaveBeenCalled();
  } finally { await screen.unmount(); }
});

test("waits for the run to end before an insertion becomes unconfirmed", async () => {
  const runtime = panelRuntime();
  let setWorking!: (working: boolean) => void;
  function WorkingHarness() {
    const [working, updateWorking] = useState(true);
    useLayoutEffect(() => { setWorking = updateWorking; }, []);
    const [items, setItems] = useState<TimelineViewItem[]>(() => runtime.pendingItems);
    const runtimeRef = useRef(runtime);
    const channelRef = useRef<PeerChannel | null>({ send: () => true } as unknown as PeerChannel);
    return <QueuedMessagesPanel items={items} isOnline isWorking={working} insertionGroupId={working ? activeGroup : undefined} getInsertionGroupId={() => working ? activeGroup : undefined} runtimeRef={runtimeRef} channelRef={channelRef} applyChange={(change) => setItems(change.items)} onError={() => {}} />;
  }
  const screen = await renderPwa(<WorkingHarness />);
  vi.useFakeTimers();
  try {
    screen.getByRole("button", { name: /Insert into conversation/ }).element().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await expect.element(screen.getByText("Inserting…", { exact: true })).toBeVisible();
    // 运行中 steer 要等本轮边界才开始，长回复超过固定窗口也不能判定未确认。
    vi.advanceTimersByTime(QUEUED_INSERTION_CONFIRMATION_TIMEOUT_MS * 3);
    await Promise.resolve();
    await expect.element(screen.getByText("Inserting…", { exact: true })).toBeVisible();
    flushSync(() => setWorking(false));
    vi.advanceTimersByTime(QUEUED_INSERTION_CONFIRMATION_TIMEOUT_MS - 1);
    await Promise.resolve();
    await expect.element(screen.getByText("Inserting…", { exact: true })).toBeVisible();
    vi.advanceTimersByTime(1);
    await Promise.resolve();
    await Promise.resolve();
    await expect.element(screen.getByText("Unconfirmed", { exact: true })).toBeVisible();
  } finally {
    vi.useRealTimers();
    await screen.unmount();
  }
});

test("an emptied drawer slides out without moving the form, recovers focus and resets on new queues and sessions", async () => {
  await page.viewport(390, 844);
  const item = queuedItem({ waiting: true });
  const tree = (items: QueuedMessageView[], scope = "one") => <div className="pwa-chat-footer" data-own-send=""><QueueComposerHarness items={items} scope={scope} /></div>;
  const screen = await renderPwa(tree([item]));
  const update = (items: QueuedMessageView[], scope?: string) => screen.rerender(<PwaUiProvider><div className="pwa-root">{tree(items, scope)}</div></PwaUiProvider>);
  try {
    const toggle = screen.getByTestId("queued-messages-toggle");
    const composer = document.querySelector<HTMLElement>(".pwa-composer")!;
    const before = composer.getBoundingClientRect();
    await finishCssTransitions();
    const drawer = queuePanel();
    const region = drawer.parentElement!;
    const { top: startTop, bottom: endTop } = region.getBoundingClientRect();
    expect(composer.querySelector<HTMLButtonElement>(".pwa-composer-tools button")?.disabled).toBe(false);
    screen.getByRole("button", { name: /^Edit queued message/ }).element().focus();
    const oldTrigger = toggle.element();
    await update([]);
    expect(oldTrigger).toHaveAttribute("inert");
    expect(screen.getByRole("button", { name: "1 queued message" }).query()).toBeNull();
    expect(region.inert).toBe(true);
    expect(region.getAttribute("aria-hidden")).toBe("true");
    await expect.element(screen.getByRole("button", { name: "Pi commands" })).toHaveFocus();
    const exit = pauseQueueTransition(drawer, "transform", 0.35);
    const mid = drawer.getBoundingClientRect().top;
    expect(mid).toBeGreaterThan(startTop + 2);
    expect(mid).toBeLessThan(endTop - 2);
    expect(composer.getBoundingClientRect().toJSON()).toEqual(before.toJSON());
    exit.finish();
    expect(drawer.getBoundingClientRect().top).toBeCloseTo(endTop);
    await expect.poll(() => region.isConnected).toBe(false);
    await update([item]);
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    const previousScopeTrigger = toggle.element();
    await update([{ ...item, text: "Another session" }], "two");
    expect(previousScopeTrigger.isConnected).toBe(false);
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByText("Another session")).toBeVisible();
    await expect.element(screen.getByText(item.text)).not.toBeInTheDocument();
  } finally {
    await screen.unmount();
  }
});

test("a row entering the drawer fades in; a leaving row fades out in place while the rest slide into its space", async () => {
  await page.viewport(390, 844);
  const three = [1, 2, 3].map((n) => queuedItem({ id: `row-${n}`, text: `Row ${n}`, waiting: true }));
  const tree = (items: QueuedMessageView[]) => <PwaUiProvider><div className="pwa-root"><QueuedMessages items={items} isOnline onInsert={() => {}} onCancel={() => {}} /></div></PwaUiProvider>;
  const screen = await renderPwa(<QueuedMessages items={three.slice(0, 2)} isOnline onInsert={() => {}} onCancel={() => {}} />);
  try {
    await finishCssTransitions();
    // 与抽屉同时出现的行随抽屉滑出，自身不再叠加一层淡入。
    expect([...document.querySelectorAll<HTMLElement>(".pwa-queued-message")].map((row) => getComputedStyle(row).opacity)).toEqual(["1", "1"]);
    await expect.poll(() => document.querySelector(".pwa-queued-messages")?.hasAttribute("data-entered")).toBe(true);
    await screen.rerender(tree(three));
    const added = [...document.querySelectorAll<HTMLElement>(".pwa-queued-message")].find((row) => row.textContent?.includes("Row 3"))!;
    expect(getComputedStyle(added).transitionProperty).toContain("opacity");
    // 抽屉在场后新加入的行单独淡入：起点透明，随后到 1。
    expect(Number(getComputedStyle(added).opacity)).toBeLessThan(1);
    await expect.poll(() => getComputedStyle(added).opacity).toBe("1");
    const list = document.querySelector<HTMLElement>(".pwa-queued-message-list")!;
    const full = Math.round(list.getBoundingClientRect().height);
    const third = Math.round(added.getBoundingClientRect().top);

    await screen.rerender(tree([three[0]!, three[2]!]));
    const leaving = document.querySelector<HTMLElement>('.pwa-queued-message[data-presence="leaving"]')!;
    expect(leaving.textContent).toContain("Row 2");
    expect(leaving.hasAttribute("inert")).toBe(true);
    expect(getComputedStyle(leaving).position).toBe("absolute");
    // 列表高度一次收回；后面的行从原位置滑到空出的位置。
    expect(Math.round(list.getBoundingClientRect().height)).toBeLessThan(full);
    expect(Math.round(added.getBoundingClientRect().top)).toBe(third);
    expect(added.getAnimations().length).toBeGreaterThan(0);
    await expect.poll(() => Math.round(added.getBoundingClientRect().top)).toBeLessThan(third);
    await expect.poll(() => added.getAnimations().length).toBe(0);
    await expect.poll(() => document.querySelector('.pwa-queued-message[data-presence="leaving"]')).toBeNull();
    expect(document.querySelectorAll(".pwa-queued-message")).toHaveLength(2);
  } finally {
    await screen.unmount();
  }
});
