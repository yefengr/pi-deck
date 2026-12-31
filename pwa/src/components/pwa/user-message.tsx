import { useContext, useState } from "react";
import { ActionIcon, Button } from "@mantine/core";
import { Pencil, RefreshCw, Undo2 } from "lucide-react";
import type { TimelineEvent } from "@/lib/pi-air/protocol-v2/schema";
import type { TimelinePending } from "@/lib/pwa/timeline-runtime";
import type { AttachmentMetadata } from "@pi-air/protocol/session";
import { useI18n, type Messages } from "@/lib/i18n";
import { AttachmentCards, readonlyAttachmentItems, type ComposerAttachmentItem } from "./attachment-cards";
import { LaunchAttachmentTiles } from "./composer-attachment-tiles";
import { CopyButton } from "./copy-button";
import { MessageSkill, messagePendingCommand, messageSkill } from "./message-skill";
import type { PublishedFileRead } from "./published-file";
import { SentAttachmentCards } from "./sent-attachment-cards";
import { EmptyHintExitContext } from "./empty-hint-exit";
import { captureWithdrawText, type MessageWithdrawTarget } from "@/lib/pwa/message-withdraw";
import "./message-withdraw.css";

type UserEvent = Extract<TimelineEvent, { kind: "user" }>;
export type UploadPresentation = {
  clientRequestId: string;
  text: string;
  tiles: readonly ComposerAttachmentItem[];
  onRemove: (id: string) => void;
  onRetry: (id: string) => void;
  disabled: boolean;
};
export type ColdMessagePresentation = { clientRequestId: string; tiles: readonly ComposerAttachmentItem[]; unconfirmed: boolean }
  & Partial<Pick<UploadPresentation, "onRemove" | "onRetry" | "disabled">>
  & { failureReason?: string; recovery?: { retry?: () => void; check?: () => void; restore?: () => void; reason?: string } };

type Props = {
  cold?: ColdMessagePresentation;
  value: TimelinePending | UserEvent;
  metadata?: AttachmentMetadata;
  entering: boolean;
  timelineKey: string;
  onRetryFailed?: (id: string) => void;
  onCheckStatus?: (id: string) => void;
  onCancelQueued?: (id: string) => void;
  canCheckStatus?: boolean;
  /** 仅在线会话的正式消息提供；缺省时附件保持只读卡片。 */
  onReadFile?: PublishedFileRead;
  onWithdraw?: (target: MessageWithdrawTarget, origin: HTMLButtonElement) => void;
  withdrawDisabled?: boolean;
};

/** 未知原因码统一退到 unavailable，不为未映射的代码留空行。 */
function failureReason(reasons: Messages["timeline"]["deliveryFailed"], code: string): string {
  return code === "queue_full" || code === "transport_unavailable" || code === "invalid_target" ? reasons[code] : reasons.unavailable;
}

/** pending 与正式记录共用同一节点；确认只替换内容与状态，不重启动效。 */
export function UserMessage({ value, metadata, entering, timelineKey, onRetryFailed, onCheckStatus, onCancelQueued, canCheckStatus = true, onReadFile, onWithdraw, withdrawDisabled, cold }: Props) {
  const { t, format } = useI18n();
  // 入场资格仅在气泡创建时确定，离线／重连不能撤下再添加动画 class。
  const emptyHintExiting = useContext(EmptyHintExitContext);
  const [animateEntrance] = useState(() => entering && !emptyHintExiting);
  const pending = value.kind === "pending" ? value : null;
  const event = value.kind === "user" ? value : null;
  const recovery = cold?.recovery;
  const retry = recovery ? recovery.retry : onRetryFailed;
  const check = recovery ? recovery.check : onCheckStatus;
  const failure = pending?.delivery === "failed" ? pending.deliveryFailure : undefined;
  const cancelled = pending?.delivery === "cancelled";
  const scopeInvalid = pending?.scopeInvalid === true;
  const unknown = pending?.delivery === "unknown_delivery";
  const queued = !scopeInvalid && pending?.delivery === "accepted" && pending.messageId === undefined && pending.cancelable === true;
  // 普通 pending／received／accepted 不占状态行，异常才在气泡下方按正常文档流排布。
  const status = recovery && unknown ? t.timeline.resumeUnconfirmed
    : recovery && failure ? recovery.reason ?? t.timeline.deliveryFailed.unavailable
    : scopeInvalid ? t.timeline.deliveryTargetUnavailable
    : cancelled ? t.timeline.cancelledKept
      : failure ? cold?.failureReason ?? (failure.code === "invalid_target" && pending?.attachments?.length
        ? t.timeline.deliveryAttachmentUnavailable : failureReason(t.timeline.deliveryFailed, failure.code))
        : unknown ? cold?.unconfirmed ? t.timeline.launchUnconfirmed : t.timeline.deliveryUnknown : queued ? t.timeline.queued : null;
  const querying = pending?.statusQuery !== undefined;
  // 旧扩展无法回答查询，核对说明取代无效点击；离线时说明恢复连接后可核对。
  const unsupported = unknown && pending?.statusQueryUnsupported === true;
  const checkable = !scopeInvalid && unknown && !unsupported && !querying && (recovery || canCheckStatus) && check !== undefined;
  const offlineUnknown = !scopeInvalid && unknown && !unsupported && (recovery ? !check : !canCheckStatus);
  const retryable = !scopeInvalid && failure?.retryable === true && retry !== undefined;
  const attachments = pending?.attachments ?? metadata?.attachments;
  const localUpload = pending ? cold : undefined;
  const text = pending?.text ?? metadata?.text;
  const label = event?.origin === "extension" ? t.timeline.srRemote : t.timeline.srYou;
  // 复制与撤回共用已展示的正文来源，不拼入附件卡片或存放路径。
  const originalText = event ? captureWithdrawText(event.blocks, metadata?.text) : "";
  const skill = messageSkill(event, metadata?.text);
  const reference = pending ? messagePendingCommand(pending.text, pending.localCommand) : skill;
  const hasCopyText = originalText.trim().length > 0 && (!skill || !!skill.copy);
  // 气泡沿用 pending 的 React key 保持动效；跨页面的定位只认已提交事件的稳定身份。
  return <div className={`pwa-user-row${pending ? " pwa-pending" : ""}`} data-viewport-row={event?.event_id ?? timelineKey}>
    <div className="pwa-user-bubble-frame">
    <article className={`pwa-message user${pending ? " pending" : ""}${animateEntrance ? " pwa-user-message-in" : ""}`}>
      <span className="pwa-sr-only">{label}</span>
      <div className="pwa-user-blocks">
        {pending || metadata ? <>
          {text ? <p>{reference ? <MessageSkill reference={reference} /> : text}</p> : null}
          {pending?.images?.map((image, index) => <img className="pwa-message-image" key={index} src={`data:${image.mime};base64,${image.data}`} alt={t.timeline.attachmentAlt(index + 1)} />)}
          {attachments?.length ? event && onReadFile ? <SentAttachmentCards attachments={attachments} onRead={onReadFile} />
            : <AttachmentCards items={readonlyAttachmentItems(attachments)} /> : localUpload?.tiles.length
              ? <LaunchAttachmentTiles items={localUpload.tiles} onRemove={localUpload.onRemove} onRetry={localUpload.onRetry} disabled={localUpload.disabled} />
              : pending?.localFiles?.length ? <AttachmentCards items={pending.localFiles.map(file => ({ ...file, status: 'draft' }))} /> : null}
        </> : event?.blocks.map((block, index) => block.type === "text" ? <p key={index}>{index === 0 && skill ? <MessageSkill reference={skill} /> : block.text}</p> : "omitted" in block ? <div className="pwa-image-omitted" key={index}>{t.timeline.imageOmitted(block.mime_type, format.number(block.byte_length))}</div> : <img className="pwa-message-image" key={index} src={`data:${block.mime_type};base64,${block.data}`} alt={t.timeline.attachmentAlt(index + 1)} />)}
      </div>
    </article>
    </div>
    {event && (onWithdraw || hasCopyText) ? <div className="pwa-user-actions">
      {onWithdraw ? <ActionIcon className="pwa-message-withdraw" variant="subtle" type="button" disabled={withdrawDisabled}
        aria-label={t.confirm.withdrawConfirm} title={t.confirm.withdrawConfirm}
        onClick={(click) => onWithdraw({ sessionId: event.session_id, messageId: event.message_id,
          text: originalText, attachments: metadata?.attachments,
          skillName: skill?.copy === originalText ? `skill:${skill.name}` : undefined }, click.currentTarget)}>
        <Undo2 size={16} aria-hidden="true" />
      </ActionIcon> : null}
      {hasCopyText ? <CopyButton className="pwa-user-copy" text={originalText} label={t.timeline.copyUserMessage} /> : null}
    </div> : null}
    {/* 正式消息接管前预留操作高度，不改变阅读位置，也不创建可交互的占位按钮。 */}
    {pending && !status && (onWithdraw || pending.text.trim()) ? <div aria-hidden="true" className="pwa-user-action-space" /> : null}
    {pending && status ? <p className="pwa-delivery-status" role="status" data-delivery={pending.delivery}>
      <span>{status}</span>
      {unknown && pending.statusQueryUnsupported ? <span>{t.timeline.deliveryUnsupported}</span> : null}
      {offlineUnknown ? <span>{t.timeline.deliveryOffline}</span> : null}
      {checkable ? <ActionIcon className="pwa-delivery-action" type="button" onClick={() => check(pending.clientRequestId)} aria-label={t.timeline.deliveryCheck} title={t.timeline.deliveryCheck}><RefreshCw size={16} aria-hidden="true" /></ActionIcon> : null}
      {unknown && querying && !unsupported && canCheckStatus ? <ActionIcon className="pwa-delivery-action" type="button" disabled aria-label={t.timeline.deliveryCheck} title={t.timeline.deliveryCheck}><RefreshCw size={16} aria-hidden="true" /></ActionIcon> : null}
      {retryable ? <ActionIcon className="pwa-delivery-action" type="button" onClick={() => retry(pending.clientRequestId)} aria-label={t.timeline.deliveryRetry} title={t.timeline.deliveryRetry}><RefreshCw size={16} aria-hidden="true" /></ActionIcon> : null}
      {recovery?.restore && failure ? <ActionIcon className="pwa-delivery-action" type="button" onClick={recovery.restore} aria-label={t.queued.restore} title={t.queued.restore}><Pencil size={16} aria-hidden="true" /></ActionIcon> : null}
      {queued && onCancelQueued ? <Button className="pwa-delivery-action" variant="transparent" size="compact-sm" type="button" onClick={() => onCancelQueued(pending.clientRequestId)} aria-label={t.timeline.cancelQueued}>{t.common.cancel}</Button> : null}
    </p> : null}
  </div>;
}
