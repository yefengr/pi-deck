import { ActionIcon, Button } from "@mantine/core";
import { CircleAlert, Paperclip, X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { CopyButton } from "./copy-button";
import type { QueuedRestoreView } from "./use-queued-restore";

export function QueueAttachmentCount({ count }: { count: number }) {
  const q = useI18n().t.queued;
  if (!count) return null;
  return <span className="pwa-queued-message-attachments" title={q.attachmentCount(count)}>
    <Paperclip size={16} aria-hidden="true" /><span aria-hidden="true">{count}</span><span className="pwa-sr-only">{q.attachmentCount(count)}</span>
  </span>;
}

export function QueueRestoreContent({ item, isOnline, onRestore, onDiscardRestore }: {
  item: QueuedRestoreView;
  isOnline: boolean;
  onRestore?: (id: string) => void;
  onDiscardRestore?: (id: string) => void;
}) {
  const q = useI18n().t.queued;
  return <div className="pwa-queued-message-copy">
    <div className="pwa-queued-message-line">
      <CircleAlert className="pwa-queued-restore-indicator" size={16} aria-hidden="true" />
      <p className="pwa-queued-message-text">{item.text || q.withdrawn}</p>
      <QueueAttachmentCount count={item.attachmentCount} />
    </div>
    <p className="pwa-queued-message-notice" role="status">{item.attachmentsUnavailable ? q.restoreAttachmentsUnavailable : q.restoreKept}</p>
    <div className="pwa-queued-message-actions pwa-queued-restore-actions">
      {onRestore && !item.attachmentsUnavailable ? <Button variant="subtle" size="compact-sm" type="button"
        disabled={!isOnline} onClick={() => onRestore(item.id)}>{q.restore}</Button> : null}
      {item.text ? <CopyButton text={item.text} label={q.copyWithdrawn} className="pwa-queued-message-dismiss" /> : null}
      {onDiscardRestore ? <ActionIcon className="pwa-queued-message-dismiss" type="button"
        aria-label={q.discardRestore} title={q.discardRestore} onClick={() => onDiscardRestore(item.id)}><X size={20} /></ActionIcon> : null}
    </div>
  </div>;
}
