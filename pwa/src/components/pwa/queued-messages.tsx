import { Component, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ActionIcon, UnstyledButton } from "@mantine/core";
import { useI18n, type Messages } from "@/lib/i18n";
import { presenceProps, usePresence } from "./use-presence";
import { detachInPlace, useLeavingItems, withLeavingItems } from "./use-leaving-items";
import { FLIP_KEY_ATTRIBUTE, useFlipLayout } from "./use-flip-layout";
import { COMPOSER_COLUMN_SELECTOR, composerViewportBounds } from "./composer-inline-panel";
import { ArrowUp, ChevronDown, CircleAlert, Clock, LoaderCircle, Paperclip, Pencil, X } from "lucide-react";
import type { AttachmentDescriptor } from "@pi-deck/protocol/session";


export type QueuedMessageView = {
  id: string;
  text: string;
  images?: { data: string; mime: string }[];
  attachments?: readonly AttachmentDescriptor[];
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

type QueuedMessagesProps = {
  items: QueuedMessageView[];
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

type QueuedMessageRowProps = {
  item: QueuedMessageView;
  index: number;
  numbered: boolean;
  isOnline: boolean;
  onInsert: (id: string) => void;
  onCancel: (id: string) => void;
  onDismissNotice?: (id: string) => void;
};

function QueuedMessageRow({ item, index, numbered, isOnline, onInsert, onCancel, onDismissNotice, leaving = false }: QueuedMessageRowProps & { leaving?: boolean }) {
  const q = useI18n().t.queued;
  const rowRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => { if (leaving) detachInPlace(rowRef.current); }, [leaving]);
  const description = queuedMessageDescription(item, index, q);
  const manageable = item.canManage && item.busy !== true && !item.dismissible;
  const attachmentCount = item.attachments?.length ?? 0;
  return <article ref={rowRef} className="pwa-queued-message" {...{ [FLIP_KEY_ATTRIBUTE]: item.id }} title={item.text || undefined} data-attention={item.attention ? "" : undefined}
    {...(leaving ? { "data-presence": "leaving", inert: true, "aria-hidden": true } : {})}>
    {numbered ? <span className="pwa-queued-message-index" aria-hidden="true">{index + 1}</span> : null}
    {item.images?.length ? <div className="pwa-queued-message-images">
      {item.images.map((image, imageIndex) => <img key={`${item.id}-${imageIndex}`} src={`data:${image.mime};base64,${image.data}`} alt={q.imageAlt(index + 1, imageIndex + 1)} />)}
    </div> : null}
    <div className="pwa-queued-message-copy">
      <div className="pwa-queued-message-line">
        <QueuedMessageStatus item={item} />
        {item.text ? <p className="pwa-queued-message-text">{item.text}</p> : null}
        {attachmentCount ? <span className="pwa-queued-message-attachments" title={q.attachmentCount(attachmentCount)}>
          <Paperclip size={16} aria-hidden="true" /><span aria-hidden="true">{attachmentCount}</span><span className="pwa-sr-only">{q.attachmentCount(attachmentCount)}</span>
        </span> : null}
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

// 在 DOM 更新前取焦点：清空会卸下入口，撤回也可能卸下当前行的按钮。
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
    const { toolbar } = snapshot;
    // 清空后优先回到相邻的命令入口，不误把焦点交给原生附件选择。
    const fallback = toolbar?.querySelector<HTMLButtonElement>(".pwa-composer-tools button[aria-expanded]:not(:disabled)")
      ?? toolbar?.querySelector<HTMLButtonElement>("button:not(:disabled)");
    (this.props.trigger.current ?? fallback)?.focus({ preventScroll: true });
  }
  render() { return null; }
}

function useQueueViewportBudget(regionRef: DrawerRefs["region"], visible: boolean) {
  useLayoutEffect(() => {
    const region = regionRef.current;
    const card = region?.closest<HTMLElement>(".pwa-composer-card");
    if (!visible || !region || !card) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const { top } = composerViewportBounds(card);
      const height = Math.max(0, Math.floor(card.getBoundingClientRect().top - top));
      const value = `${height}px`;
      if (region.style.getPropertyValue("--pwa-queued-available-height") !== value) {
        region.style.setProperty("--pwa-queued-available-height", value);
      }
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    measure();
    const observer = new ResizeObserver(schedule);
    observer.observe(card);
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
  }, [regionRef, visible]);
}

function QueuedMessageList({ items, leaving, ...actions }: Omit<QueuedMessagesProps, "onActiveChange"> & { leaving: boolean }) {
  const sectionRef = useRef<HTMLDivElement>(null);
  const leavingRows = useLeavingItems(items);
  const flip = useFlipLayout(sectionRef, { edge: true });
  // 首批行随抽屉滑出，之后加入的行才单独淡入。
  useLayoutEffect(() => {
    const section = sectionRef.current;
    section?.getBoundingClientRect();
    section?.setAttribute("data-entered", "");
  }, []);
  return <div ref={sectionRef} className="pwa-queued-messages" data-presence={leaving ? "leaving" : undefined}>
    {flip}
    <div className="pwa-queued-message-list">
      {withLeavingItems(items, leaving ? [] : leavingRows).map(({ item, index, leaving }) =>
        <QueuedMessageRow key={item.id} item={item} index={index} leaving={leaving} numbered={items.length > 1} {...actions} />)}
    </div>
  </div>;
}

/** 工具栏入口不占额外一行；抽屉只覆盖上方对话，从不参与 Composer 高度测量。 */
export function QueuedMessages({ items, onActiveChange, ...actions }: QueuedMessagesProps) {
  const q = useI18n().t.queued;
  const [opened, setOpened] = useState(false);
  const nonempty = items.length > 0;
  if (!nonempty && opened) setOpened(false);
  const expanded = nonempty && opened;
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const region = useRef<HTMLDivElement>(null);
  const presence = usePresence(expanded ? items : null, Object.is, { exit: "--pwa-duration-drawer-out" });
  const visible = presence.rendered !== null;
  useQueueViewportBudget(region, visible);
  useLayoutEffect(() => {
    if (!visible || !onActiveChange) return;
    onActiveChange(true);
    return () => onActiveChange(false);
  }, [visible, onActiveChange]);
  const attention = items.some((item) => item.attention);
  const count = q.count(items.length);

  return <>
    <QueueFocusReturn trigger={trigger} region={region} />
    {nonempty ? <UnstyledButton ref={trigger} className="pwa-queued-messages-toggle" data-testid="queued-messages-toggle" type="button"
      aria-expanded={expanded} aria-controls={id} aria-label={count} aria-description={attention ? q.needsAttention : undefined}
      onMouseDown={event => { if (document.activeElement?.matches(".pwa-composer-input") && event.currentTarget.closest(".pwa-composer-card")?.contains(document.activeElement)) event.preventDefault(); }}
      onClick={() => setOpened(!expanded)}>
      <span className="pwa-queued-messages-title">{count}</span>
      {attention ? <CircleAlert className="pwa-queued-messages-attention" size={16} aria-hidden="true" /> : null}
      <ChevronDown className="pwa-queued-messages-chevron" size={16} aria-hidden="true" />
    </UnstyledButton> : null}
    {nonempty || presence.rendered ? <div ref={region} id={id} className="pwa-composer-grow pwa-queued-messages-slot" role="region" aria-label={q.title}
      hidden={!presence.rendered} inert={!expanded} {...presenceProps(presence)}>
      {presence.rendered ? <QueuedMessageList items={presence.rendered} leaving={presence.leaving} {...actions} /> : null}
    </div> : null}
  </>;
}
