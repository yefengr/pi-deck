import { useLayoutEffect, useRef } from "react";
import { Button } from "@mantine/core";
import { CircleAlert, Download, LoaderCircle } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { fileSaveName } from "@/lib/pwa/file-preview";
import { attachmentSizeLabel } from "./attachment-cards";
import type { PublishedFileViewState } from "./published-files-context";
import { readerFocusable } from "./reader-shared";

export function FileReferenceFeedback({ state, canFetch, onDownload, onRetry }: {
  state?: PublishedFileViewState;
  canFetch: boolean;
  onDownload: () => void;
  onRetry: () => void;
}) {
  const { t, locale } = useI18n();
  const save = useRef<HTMLAnchorElement>(null);
  const focusSave = useRef(false);
  useLayoutEffect(() => {
    if (!focusSave.current || !save.current) return;
    focusSave.current = false;
    if (document.activeElement === document.body && readerFocusable(save.current)) save.current.focus({ preventScroll: true });
  }, [state?.url]);

  if (state?.phase === "opening" || state?.phase === "reading") {
    const percent = state.byteLength && state.receivedBytes > 0 && state.receivedBytes < state.byteLength
      ? Math.floor(state.receivedBytes / state.byteLength * 100) : undefined;
    return <div className="pwa-file-feedback" role="status"><span>
      <LoaderCircle className="pwa-spin" size={16} aria-hidden="true" />
      {percent === undefined ? t.files.fetching : `${t.files.fetchProgress} ${percent}%`}
    </span></div>;
  }
  const size = state?.byteLength !== undefined && attachmentSizeLabel(state.byteLength, locale);
  if (state?.phase === "manual") return <div className="pwa-file-feedback">
    <span role="status">{t.files.noPreview}</span>
    <Button variant="light" disabled={!canFetch} leftSection={<Download size={16} />} onClick={event => {
      focusSave.current = event.currentTarget === document.activeElement;
      onDownload();
    }}>{t.files.downloadOriginal}</Button>
    {size}
  </div>;
  if (state?.phase === "ready" && state.url && state.fileName) return <div className="pwa-file-feedback">
    <span role="status">{t.files.fetched}</span>
    <Button component="a" ref={save} variant="light" leftSection={<Download size={16} />} href={state.url} download={fileSaveName(state.fileName)}>{t.files.save}</Button>
    {size}
  </div>;
  const error = state?.error === "too_large" ? t.files.tooLarge
    : state?.error === "not_available" || state?.error === "permission_denied" ? t.files.unavailable
    : canFetch ? t.files.failed : t.files.offline;
  return <div className="pwa-file-feedback">
    <span role="alert"><CircleAlert size={16} aria-hidden="true" />{error}</span>
    <Button variant="transparent" disabled={!canFetch} onClick={event => {
      focusSave.current = event.currentTarget === document.activeElement;
      onRetry();
    }}>{t.common.retry}</Button>
  </div>;
}
