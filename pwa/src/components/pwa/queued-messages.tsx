import { Component, useContext, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ActionIcon } from "@mantine/core";
import { useI18n, type Messages } from "@/lib/i18n";
import { presenceProps, usePresence } from "./use-presence";
import { detachInPlace, useLeavingItems, withLeavingItems } from "./use-leaving-items";
import { FLIP_KEY_ATTRIBUTE, useFlipLayout } from "./use-flip-layout";
import { COMPOSER_COLUMN_SELECTOR, composerHintLayer, composerViewportBounds } from "./composer-inline-panel";
import { ComposerQueueLayerContext } from "./composer-queue-layer";
import { ArrowUp, CircleAlert, Clock, LoaderCircle, Paperclip, Pencil, X } from "lucide-react";
import type { AttachmentDescriptor } from "@pi-deck/protocol/session";
import { LaunchAttachmentTiles } from "./composer-attachment-tiles";
import type { UploadPresentation } from "./user-message";
import type { QueuedRestoreView } from "./use-queued-restore";
import { QueueAttachmentCount, QueueRestoreContent } from "./queue-restore-content";

export type QueuedMessageView = {
  id: string;
  text: string;
  images?: { data: string; mime: string }[];
  attachments?: readonly AttachmentDescriptor[];
  attachmentCount?: number;
  status: string;
  /** 仍在排队等待、可插入或撤回：只显示时钟，状态文字仅供读屏。 */
  waiting?: boolean;
  /** 插入、撤回或发送正在进行：状态前显示运行中旋转图标。 */
  pending?: boolean;
  notice?: string;
  /** 需要用户关注（如插入未确认）：告警图标，状态与说明用运行色，普通排队保持中性。 */
  attention?: boolean;
  dismissible?: boolean;
  canManage: boolean;
  /** 展示夹具可省略；真实队列项从权威快照提供。 */
  canInsert?: boolean;
  busy?: boolean;
};

type QueueDisplayRow = QueuedMessageView | { id: string; upload: UploadPresentation } | { id: string; restore: QueuedRestoreView };
type RestoreActions = { onRestore?: (id: string) => void; onDiscardRestore?: (id: string) => void };

type QueuedMessagesProps = RestoreActions & {
  items: QueuedMessageView[];
  upload?: UploadPresentation;
  restores?: QueuedRestoreView[];
  isOnline: boolean;
  onInsert: (id: string) => void;
  onCancel: (id: string) => void;
  onDismissNotice?: (id: string) => void;
  onActiveChange?: (active: boolean) => void;
};

function queuedMessageDescription(item: QueuedMessageView, index: number, t: Messages["queued"]) {
  return t.description(index + 1, item.text.trim());
}

function QueuedMessageStatus({ item }: { item: QueuedMessageView }) {
  const icon = item.waiting ? <Clock size={16} aria-hidden="true" />
    : item.pending ? <LoaderCircle className="pwa-spin" size={16} aria-hidden="true" />
      : item.attention ? <CircleAlert size={16} aria-hidden="true" />
        : null;
  return <span className="pwa-queued-message-status" data-pending={item.pending ? "" : undefined} title={item.waiting ? item.status : undefined}>
    {icon}<span className={item.waiting ? "pwa-sr-only" : undefined}>{item.status}</span>
  </span>;
}

type QueuedMessageRowProps = RestoreActions & {
  item: QueueDisplayRow;
  index: number;
  numbered: boolean;
  isOnline: boolean;
  onInsert: (id: string) => void;
  onCancel: (id: string) => void;
  onDismissNotice?: (id: string) => void;
};

function QueuedMessageRow({ item, index, numbered, isOnline, onInsert, onCancel, onDismissNotice, onRestore, onDiscardRestore, leaving = false }: QueuedMessageRowProps & { leaving?: boolean }) {
  const q = useI18n().t.queued;
  const rowRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => { if (leaving) detachInPlace(rowRef.current); }, [leaving]);
  const rowProps = { ref: rowRef, [FLIP_KEY_ATTRIBUTE]: `${"restore" in item ? "restore" : "upload" in item ? "local" : "queue"}:${item.id}`,
    ...(leaving ? { "data-presence": "leaving", inert: true, "aria-hidden": true as const } : {}) };
  if ("upload" in item) {
    const { text, tiles, onRemove, onRetry, disabled } = item.upload;
    return <article {...rowProps} className="pwa-queued-message pwa-queued-message-upload" title={text || undefined}>
      <div className="pwa-queued-message-copy">
        <div className="pwa-queued-message-line">
          <span className="pwa-queued-message-status">{q.notYetQueued}</span>
          {text ? <p className="pwa-queued-message-text">{text}</p> : null}
        </div>
        {/* 抽屉的补位以整行为单位，子方块不再叠加同一次位移。 */}
        {tiles.length ? <LaunchAttachmentTiles items={tiles} onRemove={onRemove} onRetry={onRetry} disabled={disabled} trackLayout={false} /> : null}
      </div>
    </article>;
  }
  if ("restore" in item) return <article {...rowProps} className="pwa-queued-message pwa-queued-message-restore"
    title={item.restore.text || undefined} data-attention="">
    <QueueRestoreContent item={item.restore} isOnline={isOnline} onRestore={onRestore} onDiscardRestore={onDiscardRestore} />
  </article>;
  const description = queuedMessageDescription(item, index, q);
  const manageable = item.canManage && item.busy !== true && !item.dismissible;
  return <article {...rowProps} className="pwa-queued-message" title={item.text || undefined} data-attention={item.attention ? "" : undefined}>
    {numbered ? <span className="pwa-queued-message-index" aria-hidden="true">{index + 1}</span> : null}
    {item.images?.length ? <div className="pwa-queued-message-images">
      {item.images.map((image, imageIndex) => <img key={`${item.id}-${imageIndex}`} src={`data:${image.mime};base64,${image.data}`} alt={q.imageAlt(index + 1, imageIndex + 1)} />)}
    </div> : null}
    <div className="pwa-queued-message-copy">
      <div className="pwa-queued-message-line">
        <QueuedMessageStatus item={item} />
        {item.text ? <p className="pwa-queued-message-text">{item.text}</p> : null}
        <QueueAttachmentCount count={item.attachmentCount ?? item.attachments?.length ?? 0} />
      </div>
      {item.notice ? <p className="pwa-queued-message-notice">{item.notice}</p> : null}
    </div>
    <div className="pwa-queued-message-actions">
      {manageable ? <>
        {item.canInsert !== false ? <ActionIcon className="pwa-queued-message-insert" type="button" disabled={!isOnline} onClick={() => onInsert(item.id)} aria-label={q.insertLabel(description)} title={q.insertLabel(description)}><ArrowUp size={20} /></ActionIcon> : null}
        <ActionIcon className="pwa-queued-message-cancel" type="button" disabled={!isOnline} onClick={() => onCancel(item.id)} aria-label={q.cancelLabel(description)} title={q.cancelLabel(description)}><Pencil size={20} /></ActionIcon>
      </> : null}
      {item.dismissible && onDismissNotice ? <ActionIcon className="pwa-queued-message-dismiss" type="button" onClick={() => onDismissNotice(item.id)} aria-label={q.dismissLabel(description)} title={q.dismissLabel(description)}><X size={20} /></ActionIcon> : null}
    </div>
  </article>;
}

type DrawerRefs = {
  trigger: RefObject<HTMLButtonElement | null>;
  region: RefObject<HTMLDivElement | null>;
};

// 在 DOM 更新前取焦点：清空后入口不再可用，撤回也可能卸下当前行的按钮。
class QueueFocusReturn extends Component<DrawerRefs> {
  getSnapshotBeforeUpdate() {
    const { trigger, region } = this.props;
    const active = document.activeElement;
    if (active !== trigger.current && !region.current?.contains(active)) return null;
    return { active, toolbar: trigger.current?.closest(".pwa-composer-footer") };
  }
  componentDidUpdate(_previous: DrawerRefs, _state: unknown, snapshot: ReturnType<QueueFocusReturn["getSnapshotBeforeUpdate"]>) {
    const active = snapshot?.active;
    if (!active || (active.isConnected && !active.closest("[inert], :disabled"))) return;
    const trigger = this.props.trigger.current;
    if (trigger && !trigger.closest("[inert], :disabled")) {
      trigger.focus({ preventScroll: true });
      return;
    }
    const { toolbar } = snapshot;
    // 清空后优先回到相邻的命令入口，不误把焦点交给原生附件选择。
    const fallback = toolbar?.querySelector<HTMLButtonElement>(".pwa-composer-tools button[aria-expanded]:not(:disabled)")
      ?? toolbar?.querySelector<HTMLButtonElement>("button:not(:disabled, [inert])");
    fallback?.focus({ preventScroll: true });
  }
  render() { return null; }
}

function useQueueViewportBudget(triggerRef: DrawerRefs["trigger"], regionRef: DrawerRefs["region"], visible: boolean) {
  useLayoutEffect(() => {
    const region = regionRef.current;
    const card = triggerRef.current?.closest<HTMLElement>(".pwa-composer-card");
    if (!visible || !region || !card) return;
    const hint = composerHintLayer(card);
    let frame = 0;
    const measure = () => {
      frame = 0;
      const { top } = composerViewportBounds(card);
      const height = Math.max(0, Math.floor(card.getBoundingClientRect().top - top - (hint?.getBoundingClientRect().height ?? 0)));
      const value = `${height}px`;
      if (region.style.getPropertyValue("--pwa-queued-available-height") !== value) {
        region.style.setProperty("--pwa-queued-available-height", value);
      }
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    measure();
    const observer = new ResizeObserver(schedule);
    observer.observe(card);
    if (hint) observer.observe(hint);
    const column = card.closest(COMPOSER_COLUMN_SELECTOR);
    if (column) observer.observe(column);
    const viewport = window.visualViewport;
    viewport?.addEventListener("resize", schedule);
    viewport?.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      viewport?.removeEventListener("resize", schedule);
      viewport?.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [triggerRef, regionRef, visible]);
}

/** 抽屉开合走 transform，增删行由 useFlipLayout 过渡上沿；只在动画期间逐帧追踪绘制位置。 */
function useQueueHintPosition(sectionRef: RefObject<HTMLDivElement | null>) {
  const update = useRef<() => void>(null);
  useLayoutEffect(() => {
    const section = sectionRef.current;
    const composer = section?.closest<HTMLElement>(".pwa-composer");
    const card = composer?.querySelector<HTMLElement>(".pwa-composer-card");
    if (!section || !composer || !card) return;
    const owner = composer.closest<HTMLElement>(".pwa-chat-footer") ?? composer;
    const hint = composerHintLayer(card);
    let frame = 0;
    const sync = () => {
      if (!hint?.offsetHeight) { owner.style.removeProperty("--pwa-queue-rise"); return; }
      const clip = getComputedStyle(section).clipPath;
      const inset = clip.startsWith("inset(") ? Number.parseFloat(clip.slice("inset(".length)) : 0;
      const rise = Math.max(0, card.getBoundingClientRect().top - section.getBoundingClientRect().top - inset);
      const value = `${rise}px`;
      if (owner.style.getPropertyValue("--pwa-queue-rise") !== value) owner.style.setProperty("--pwa-queue-rise", value);
      if (!frame && section.getAnimations().some(animation => animation.pending || animation.playState === "running")) {
        frame = requestAnimationFrame(tick);
      }
    };
    const tick = () => { frame = 0; sync(); };
    update.current = sync;
    // @starting-style 的首帧可能还没创建过渡；保留首个采样，不因 React 同帧再次提交而重排时钟。
    if (hint?.offsetHeight) frame = requestAnimationFrame(tick);
    const observer = new ResizeObserver(sync);
    observer.observe(section);
    if (hint) observer.observe(hint);
    section.addEventListener("transitionrun", sync);
    return () => {
      observer.disconnect();
      section.removeEventListener("transitionrun", sync);
      cancelAnimationFrame(frame);
      update.current = null;
      owner.style.removeProperty("--pwa-queue-rise");
    };
  }, [sectionRef]);
  useLayoutEffect(() => { update.current?.(); });
}

function QueuedMessageList({ rows, numbered, leaving, ...actions }: Omit<QueuedMessagesProps, "onActiveChange" | "items" | "upload" | "restores"> & {
  rows: QueueDisplayRow[]; numbered: boolean; leaving: boolean;
}) {
  const sectionRef = useRef<HTMLDivElement>(null);
  const leavingRows = useLeavingItems(rows);
  const flip = useFlipLayout(sectionRef, { edge: true });
  useQueueHintPosition(sectionRef);
  // 首批行随抽屉滑出，之后加入的行才单独淡入。
  useLayoutEffect(() => {
    const section = sectionRef.current;
    section?.getBoundingClientRect();
    section?.setAttribute("data-entered", "");
  }, []);
  return <div ref={sectionRef} className="pwa-queued-messages" data-presence={leaving ? "leaving" : undefined}>
    {flip}
    <div className="pwa-queued-message-list">
      {withLeavingItems(rows, leaving ? [] : leavingRows).map(({ item, index, leaving }) =>
        <QueuedMessageRow key={item.id} item={item} index={index} leaving={leaving} numbered={numbered} {...actions} />)}
    </div>
  </div>;
}

/** 工具栏入口不占额外一行；抽屉只覆盖上方对话，从不参与 Composer 高度测量。 */
export function QueuedMessages({ items, upload, restores, onActiveChange, ...actions }: QueuedMessagesProps) {
  const q = useI18n().t.queued;
  const layer = useContext(ComposerQueueLayerContext);
  // 正式队列按电脑快照计数；同一请求由正式条目接管时复用原行，不保留本地副本。
  const localUpload = upload && !items.some(item => item.id === upload.clientRequestId) ? upload : undefined;
  const rows = useMemo(() => {
    const queued = localUpload ? [...items, { id: localUpload.clientRequestId, upload: localUpload }] : items;
    return restores?.length ? [...queued, ...restores.map(restore => ({ id: `restore:${restore.id}`, restore }))] : queued;
  }, [items, localUpload, restores]);
  // 只记住本轮手动收起的选择；条目增减不打断用户，清空后下一轮重新展开。
  const [collapsed, setCollapsed] = useState(false);
  const nonempty = rows.length > 0;
  if (!nonempty && collapsed) setCollapsed(false);
  const expanded = nonempty && !collapsed;
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const region = useRef<HTMLDivElement>(null);
  const presence = usePresence(expanded ? { rows, numbered: items.length > 1 } : null,
    (left, right) => left.numbered === right.numbered && Object.is(left.rows, right.rows), { exit: "--pwa-duration-drawer-out" });
  // 带着已有队列挂载时，要等 Composer 的 Portal 容器就绪再测量可用高度。
  const visible = layer !== null && presence.rendered !== null;
  useQueueViewportBudget(trigger, region, visible);
  useLayoutEffect(() => {
    if (!visible || !onActiveChange) return;
    onActiveChange(true);
    return () => onActiveChange(false);
  }, [visible, onActiveChange]);
  // 计数清零时保留最后一份显示内容与占位，淡完再让同排控件补位。
  const hasRestore = Boolean(restores?.length);
  const waiting = localUpload?.tiles.length === 0;
  const queueLabel = waiting ? [items.length ? q.count(items.length) : '', q.notYetQueued].filter(Boolean).join(' · ')
    : localUpload ? items.length ? q.countWithUpload(q.count(items.length)) : q.localUpload : items.length ? q.count(items.length) : '';
  const triggerPresence = usePresence(nonempty ? {
    count: items.length, uploading: Boolean(localUpload?.tiles.length), restoring: hasRestore,
    label: hasRestore ? q.withRestore(queueLabel) : queueLabel,
    attention: hasRestore || items.some(item => item.attention),
  } : null, (left, right) => left.count === right.count && left.uploading === right.uploading && left.label === right.label && left.attention === right.attention && left.restoring === right.restoring);
  const triggerView = triggerPresence.rendered;
  const drawer = nonempty || visible ? <div ref={region} id={id} className="pwa-queued-messages-slot" role="region" aria-label={q.title}
    hidden={!visible} inert={!expanded} {...presenceProps(presence)}>
    {presence.rendered ? <QueuedMessageList {...presence.rendered} leaving={presence.leaving} {...actions} /> : null}
  </div> : null;

  return <>
    <QueueFocusReturn trigger={trigger} region={region} />
    {triggerView ? <ActionIcon ref={trigger} className="pwa-composer-icon pwa-queued-messages-toggle pwa-presence" data-testid="queued-messages-toggle" type="button"
      aria-expanded={expanded} aria-controls={id} aria-label={triggerView.label} aria-description={triggerView.attention ? q.needsAttention : undefined} {...presenceProps(triggerPresence)}
      onMouseDown={event => { if (document.activeElement?.matches(".pwa-composer-input") && event.currentTarget.closest(".pwa-composer-card")?.contains(document.activeElement)) event.preventDefault(); }}
      onClick={nonempty ? () => setCollapsed(!collapsed) : undefined}>
      {triggerView.count ? <span aria-hidden="true">{triggerView.count}</span> : null}
      {!triggerView.count && !triggerView.uploading && !triggerView.restoring ? <span aria-hidden="true">…</span> : null}
      {triggerView.uploading ? <Paperclip className="pwa-queued-upload-indicator" size={16} aria-hidden="true" /> : null}
      {triggerView.restoring ? <CircleAlert className="pwa-queued-restore-indicator" size={16} aria-hidden="true" /> : null}
    </ActionIcon> : null}
    {layer === undefined ? drawer : layer && drawer ? createPortal(drawer, layer) : null}
  </>;
}
