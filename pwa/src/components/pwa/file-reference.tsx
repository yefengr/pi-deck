import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { FileReference } from "@pi-deck/protocol/session";
import { useI18n } from "@/lib/i18n";
import { fileSaveName } from "@/lib/pwa/file-preview";
import { fileKey, type FileReaderSource } from "@/lib/pwa/file-source";
import { usePublishedFilesView, type PublishedFileViewState } from "./published-files-context";
import { readerFocusable, readerHasOverlay } from "./reader-shared";

export const FileReferenceActions = createContext<{
  live: boolean;
  canOpen: () => boolean;
  onRead: (file: FileReaderSource, trigger: HTMLButtonElement) => void;
} | null>(null);

type Interaction = { phase: "opening" | "error" | "manual" | "downloaded"; intent: "view" | "download" };
const canRead = (result: PublishedFileViewState) => result.preview?.kind === "image" ? !!result.url
  : result.preview?.kind === "text" && result.text !== undefined;

export function FileReferenceLink({ reference, children, title }: { reference?: FileReference; children: ReactNode; title?: string }) {
  const { t } = useI18n();
  const files = usePublishedFilesView();
  const actions = useContext(FileReferenceActions);
  const scope = files?.scopeToken;
  const key = reference ? fileKey({ reference }) : undefined;
  const enabled = !!reference && actions?.live === true && files?.canFetch === true && !!files.refreshReference;
  const pending = useRef<object | null>(null);
  const save = useRef<HTMLAnchorElement>(null);
  const focusSave = useRef(false);
  const [interaction, setInteraction] = useState<Interaction>();
  const [source, setSource] = useState({ key, scope, enabled });
  if (source.key !== key || source.scope !== scope || source.enabled !== enabled) {
    setSource({ key, scope, enabled });
    setInteraction(undefined);
  }
  useLayoutEffect(() => () => { pending.current = null; focusSave.current = false; }, [key, scope, enabled]);
  useLayoutEffect(() => {
    if (!focusSave.current) return;
    focusSave.current = false;
    if (document.activeElement === document.body && readerFocusable(save.current)) save.current.focus({ preventScroll: true });
  }, [interaction]);

  if (!reference || key === undefined || !enabled || !files?.refreshReference || !actions) return <span title={title}>{children}</span>;
  const result = files.getState(key);
  const acquiring = interaction?.phase === "opening";
  const download = interaction?.phase === "downloaded" && result?.phase === "ready" && result.fileName && result.url
    ? { name: result.fileName, url: result.url } : undefined;
  const showDownload = interaction?.phase === "manual" || interaction?.phase === "downloaded" || interaction?.intent === "download";
  const errorText = result?.error === "too_large" ? t.files.tooLarge
    : result?.error === "not_available" || result?.error === "permission_denied" ? t.files.unavailable
    : t.files.failed;

  const refresh = files.refreshReference;
  const acquire = async (intent: "view" | "download", trigger: HTMLButtonElement) => {
    if (pending.current || !actions.canOpen() || files.scopeToken !== scope) return;
    const request = {};
    pending.current = request;
    const current = () => pending.current === request && files.scopeToken === scope && trigger.isConnected;
    trigger.focus({ preventScroll: true });
    setInteraction({ phase: "opening", intent });
    try {
      // 每次点击重新读取原件；同一次读取产生的 Blob 仍由现有缓存负责保存。
      await refresh({ reference }, intent);
      if (!current()) return;
      const acquired = files.getState(key);
      if (acquired?.phase === "manual") setInteraction({ phase: "manual", intent });
      else if (acquired?.phase === "ready" && acquired.fileName && acquired.mimeType && acquired.byteLength !== undefined) {
        if (intent === "download" && acquired.url) {
          focusSave.current = document.activeElement === trigger;
          setInteraction({ phase: "downloaded", intent });
        } else if (intent === "view" && canRead(acquired)) {
          setInteraction(undefined);
          if (document.activeElement === trigger && readerFocusable(trigger) && !readerHasOverlay(null)) {
            actions.onRead({ reference, file_name: acquired.fileName, mime_type: acquired.mimeType, byte_length: acquired.byteLength }, trigger);
          }
        } else setInteraction({ phase: "error", intent });
      } else if (acquired?.error === "cancelled") setInteraction(undefined);
      else setInteraction({ phase: "error", intent });
    } catch {
      if (current()) setInteraction({ phase: "error", intent });
    } finally {
      if (pending.current === request) pending.current = null;
    }
  };

  return <>
    <button type="button" className="pwa-file-reference" title={title} aria-busy={acquiring || undefined}
      onClick={event => { void acquire("view", event.currentTarget); }}>{children}</button>
    {acquiring ? <span className="pwa-file-reference-status" role="status">{t.files.fetching}</span>
      : interaction?.phase === "error" ? <span className="pwa-file-reference-status" role="alert">{errorText}</span>
      : interaction?.phase === "manual" ? <span className="pwa-file-reference-status" role="status">{t.files.noPreview}</span> : null}
    {download ? <a ref={save} className="pwa-file-reference-action" href={download.url} download={fileSaveName(download.name)}>{t.files.save}</a>
      : showDownload ? <button type="button" className="pwa-file-reference pwa-file-reference-action" aria-busy={acquiring || undefined}
        onClick={event => { void acquire("download", event.currentTarget); }}>{t.files.downloadOriginal}</button> : null}
  </>;
}
