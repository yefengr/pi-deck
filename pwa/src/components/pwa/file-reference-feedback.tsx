import { useLayoutEffect, useRef, type MouseEvent } from "react";
import { Button } from "@mantine/core";
import { CircleAlert, Download, LoaderCircle, X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { fileSaveName } from "@/lib/pwa/file-preview";
import { attachmentSizeLabel } from "./attachment-cards";
import type { PublishedFileViewState } from "./published-files-context";
import { readerFocusable } from "./reader-shared";

export function FileReferenceFeedback({ state, canFetch, downloadBusy, onDownload, onRetry, onSave, onCancel, downloadStatus }: {
  downloadBusy: boolean;
  state?: PublishedFileViewState;
  canFetch: boolean;
  onDownload: () => void;
  onRetry: () => void;
  onSave?: (event: MouseEvent<HTMLAnchorElement>, url: string) => void;
  onCancel?: () => void;
  downloadStatus?: string;
}) {
  const { t, locale } = useI18n();
  const action = useRef<HTMLButtonElement>(null);
  const save = useRef<HTMLAnchorElement>(null);
  const restoreFocus = useRef(false);
  useLayoutEffect(() => {
    // 加载时按钮会卸载；只有焦点仍落在 body 时，才交给本次结果的操作入口。
    const target = save.current ?? action.current;
    if (!restoreFocus.current || !target) return;
    restoreFocus.current = false;
    if (document.activeElement === document.body && readerFocusable(target)) target.focus({ preventScroll: true });
  }, [state?.phase]);

  if (state?.phase === "opening" || state?.phase === "reading") {
    const percent = state.byteLength && state.receivedBytes > 0 && state.receivedBytes < state.byteLength
      ? Math.floor(state.receivedBytes / state.byteLength * 100) : undefined;
    return <div className="pwa-file-feedback" role={onCancel ? undefined : "status"}><span role={onCancel ? "status" : undefined}>
      <LoaderCircle className="pwa-spin" size={16} aria-hidden="true" />
      {downloadStatus ?? (percent === undefined ? t.files.fetching : `${t.files.fetchProgress} ${percent}%`)}
    </span>{onCancel && <Button variant="transparent" leftSection={<X size={16} aria-hidden="true" />} onClick={onCancel}>{t.common.cancel}</Button>}</div>;
  }
  const size = state?.byteLength !== undefined && attachmentSizeLabel(state.byteLength, locale);
  if (state?.phase === "manual") return <div className="pwa-file-feedback">
    <span role="status">{t.files.noPreview}</span>
    <Button ref={action} variant="light" disabled={!canFetch || downloadBusy} leftSection={<Download size={16} />} onClick={event => {
      restoreFocus.current = event.currentTarget === document.activeElement;
      onDownload();
    }}>{t.files.downloadOriginal}</Button>
    {size}
  </div>;
  if (state?.phase === "ready" && state.url && state.fileName) return <div className="pwa-file-feedback">
    <span role="status">{downloadStatus ?? (state.preview?.kind === "none" ? `${t.files.noPreview} · ${t.files.fetched}` : t.files.fetched)}</span>
    <Button component="a" ref={save} variant="light" leftSection={<Download size={16} />} href={state.url} download={fileSaveName(state.fileName)}
      onClick={event => onSave?.(event, state.url!)}>{t.files.save}</Button>
    {size}
  </div>;
  const error = state?.error === "unsupported" ? t.attachments.fetchUpgrade
    : state?.error === "file_changed" || state?.error === "integrity_mismatch" ? t.attachments.originalChanged
    : state?.error === "no_space" ? t.files.noMemory
    : state?.error === "too_large" ? t.files.tooLarge
    : state?.error === "not_available" || state?.error === "permission_denied" ? t.files.unavailable
    : canFetch ? t.files.failed : t.files.offline;
  return <div className="pwa-file-feedback">
    <span role="alert"><CircleAlert size={16} aria-hidden="true" />{error}</span>
    <Button ref={action} variant="transparent" disabled={!canFetch || downloadBusy} onClick={event => {
      restoreFocus.current = event.currentTarget === document.activeElement;
      onRetry();
    }}>{t.common.retry}</Button>
  </div>;
}
