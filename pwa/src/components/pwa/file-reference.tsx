import { createContext, useContext, useId, type ReactNode } from "react";
import type { FileReference } from "@pi-air/protocol/session";
import { fileKey, type FileReferenceSource } from "@/lib/pwa/file-source";
import { useI18n } from "@/lib/i18n";
import { FileDownloadButton, TemporaryFileRelease, fileDownloadError, fileDownloadPending, useFileDownloadStatus, useMediaScope } from "./media-delivery";
import { publishedFileError } from "./media-thumbnail";
import { usePublishedFilesView } from "./published-files-context";
import { readerHasOverlay } from "./reader-shared";
import { useReaderTrigger } from "./reader-layout";
import { MOBILE_LAYOUT_QUERY } from "@/lib/ui/viewport-queries";
import { FileReferenceWaitContext } from "./file-reference-wait";

export const FileReferenceActions = createContext<{
  live: boolean;
  canOpen: () => boolean;
  onRead: (file: FileReferenceSource, trigger: HTMLButtonElement) => void;
} | null>(null);

export function FileReferenceLink({ reference, imageHint, videoHint, children, title }: { reference?: FileReference; imageHint?: boolean; videoHint?: boolean; children: ReactNode; title?: string }) {
  const files = usePublishedFilesView();
  const actions = useContext(FileReferenceActions);
  const workspace = useContext(FileReferenceWaitContext);
  const { t } = useI18n();
  const triggerProps = useReaderTrigger();
  const mediaScope = useMediaScope();
  const downloadStatus = useFileDownloadStatus();
  const labelId = useId();
  if (!reference || !actions?.live || !files) return <span title={title}>{children}</span>;

  const scope = files.scopeToken;
  const file = { reference };
  const id = fileKey(file);
  const state = files.getState(id);
  const pending = fileDownloadPending(files, id, state, mediaScope);
  const error = fileDownloadError(files, id, state, mediaScope);
  const status = !error ? downloadStatus(state, state?.byteLength, pending) : undefined;
  const open = (trigger: HTMLButtonElement) => {
    if (!files.refreshReference || !actions.canOpen() || files.scopeToken !== scope || readerHasOverlay(null)
      || workspace?.blocked && window.matchMedia(MOBILE_LAYOUT_QUERY).matches) return;
    // 只在点击原链接时打开阅读器，不由下载或迟到的状态更新抢焦点。
    void files.refreshReference(file, "view");
    actions.onRead(file, trigger);
  };
  return <span className="pwa-file-reference-item">
    {files.canFetch && files.refreshReference ? <button id={labelId} type="button" className="pwa-file-reference" data-reference-image-hint={imageHint || undefined}
      data-reference-video-hint={videoHint || undefined} title={title} {...triggerProps} onClick={event => open(event.currentTarget)}>{children}</button>
      : <span id={labelId} title={title}>{children}</span>}
    <FileDownloadButton file={file} files={files} name={state?.fileName ?? t.files.downloadOriginal} canFetch={files.canFetch}
      pending={pending} error={error} describedBy={labelId} saveFromPreview={false} />
    {status ? <span className="pwa-published-meta pwa-file-reference-status" role="status">{status}</span>
      : error ? <span className="pwa-published-error pwa-file-reference-status" role="alert">{publishedFileError(error, t.files)}</span> : null}
    <TemporaryFileRelease files={files} id={id} inline />
    {files.savedCopies?.(id).map(savedId => {
      const copy = files.getState(savedId);
      if (!copy?.fileName) return null;
      return <span key={savedId} className="pwa-file-reference-status">
        <FileDownloadButton file={file} files={files} savedId={savedId} name={copy.fileName} pending={false} canFetch={false} named />
        {copy.fileName} · {downloadStatus(copy, copy.byteLength, false)}
        <TemporaryFileRelease files={files} id={savedId} inline />
      </span>;
    })}
  </span>;
}
