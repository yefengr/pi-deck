import { createContext, useContext, useLayoutEffect, useState, useSyncExternalStore, type MouseEvent } from "react";
import { ActionIcon, Button } from "@mantine/core";
import { Download, RefreshCw, X } from "lucide-react";
import { FILE_PREVIEW_MAX_BYTES, FILE_AUTO_IMAGE_BYTES, type PublishedFileDescriptor } from "@pi-air/protocol/session";
import { useI18n } from "@/lib/i18n";
import { fileKey, type FileSource, type FileSourceDescriptor } from "@/lib/pwa/file-source";
import { fileSaveName } from "@/lib/pwa/file-preview";
import type { MediaAccess } from "@/lib/pwa/media-access";
import { videoHint } from "@/lib/pwa/video-preview";
import { usePublishedFilesView, type PublishedFilesView, type PublishedFileViewState } from "./published-files-context";

export const IMAGE_MIME = /^image\/(png|jpeg|webp|gif)$/;
export const MediaContext = createContext<{ access: MediaAccess; navigation: number }>({ access: "online", navigation: 0 });
export const useMediaAccess = () => useContext(MediaContext).access;
export const useMediaNavigation = () => useContext(MediaContext).navigation;

export function mediaInfo(file: PublishedFileDescriptor, state?: PublishedFileViewState) {
  const mime = state?.mimeType ?? file.mime_type;
  const preview = state?.preview;
  if (preview ? preview.kind === "image" : IMAGE_MIME.test(mime)) {
    if ((state?.byteLength ?? file.byte_length) > FILE_PREVIEW_MAX_BYTES) return null;
    const known = preview?.kind === "image";
    return { kind: "image" as const, manual: (state?.byteLength ?? file.byte_length) > FILE_AUTO_IMAGE_BYTES,
      known, ratio: known ? preview.width / preview.height : 1 };
  }
  if (preview ? preview.kind !== "video" : !videoHint(state?.fileName ?? file.file_name, mime)) return null;
  const poster = state?.poster ?? file.poster;
  return { kind: "video" as const, manual: false, known: !!poster, ratio: poster ? poster.width / poster.height : 16 / 9 };
}

/** view 会抢占异件下载，只有已在内存的原件可以直接展示。 */
export function mediaBusy(files: PublishedFilesView, id: string) {
  return files.active && files.activeKey !== id && files.activeIntent === "download" && files.getState(id)?.phase !== "ready";
}

// 不持有原件、URL 或 React 节点。下载意图属于作用域，不属于触发它的临时按钮。
export class MediaScope {
  private readonly ratios = new Map<string, number>();
  private readonly attempts = new Set<string>();
  private readonly expansions = new Set<string>();
  private readonly saves = new Map<string, object>();
  private readonly failures = new Map<string, string>();
  private readonly listeners = new Set<() => void>();
  private revision = 0;
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  readonly snapshot = () => this.revision;
  private changed() {
    this.revision++;
    for (const listener of this.listeners) listener();
  }
  ratio(file: PublishedFileDescriptor, state?: PublishedFileViewState) {
    const info = mediaInfo(file, state);
    return info?.kind === "image" ? this.ratios.get(file.publication_id) ?? info.ratio : info?.ratio ?? 1;
  }
  decoded(id: string, width: number, height: number) {
    if (width <= 0 || height <= 0 || this.ratios.get(id) === width / height) return;
    this.ratios.set(id, width / height);
    this.changed();
  }
  expanded(id: string) { return this.expansions.has(id); }
  setExpanded(ids: readonly string[], value: boolean) {
    for (const id of ids) {
      if (value) this.expansions.add(id);
      else this.expansions.delete(id);
    }
    this.changed();
  }
  attempted(id: string) { return this.attempts.has(id); }
  markAttempted(id: string) { this.attempts.add(id); }
  pending(id: string) { return this.saves.has(id); }
  error(id: string) { return this.failures.get(id); }
  invalidate() {
    this.saves.clear();
    this.failures.clear();
  }
  cancel(files: PublishedFilesView, id: string) {
    if (!this.saves.delete(id)) return;
    if (files.activeKey === id) files.cancel(id, "card");
    this.changed();
  }
  async save(files: PublishedFilesView, file: FileSource) {
    const id = fileKey(file);
    if (this.pending(id) || !files.canFetch || downloadBlocked(files, id)) return;
    this.markAttempted(id);
    if (files.download) {
      // 读者只持预览租约；显式下载始终由来源持有，任一入口都能取消同一任务。
      await files.download(file, "card").catch(() => undefined);
      return;
    }
    // 只在旧组件替身不提供统一下载时沿用 open；这里不接管浏览器保存。
    const token = files.scopeToken;
    const request = {};
    const current = () => this.saves.get(id) === request && token === files.scopeToken;
    this.saves.set(id, request);
    this.failures.delete(id);
    this.changed();
    try {
      await files.open(file as FileSourceDescriptor, "download");
      if (!current()) return;
      const result = files.getState(id);
      if (result?.phase === "error" && result.error !== "cancelled") this.failures.set(id, result.error ?? "io_error");
    } catch {
      if (current()) this.failures.set(id, "io_error");
    } finally {
      if (current()) {
        this.saves.delete(id);
        this.changed();
      }
    }
  }
}

const scopes = new WeakMap<object, MediaScope>();
export function useMediaScope() {
  const token = usePublishedFilesView()?.scopeToken;
  const [empty] = useState(() => new MediaScope());
  let scope = token ? scopes.get(token) : undefined;
  if (!scope && token) {
    scope = new MediaScope();
    scopes.set(token, scope);
  }
  const selected = scope ?? empty;
  useSyncExternalStore(selected.subscribe, selected.snapshot, selected.snapshot);
  return selected;
}

/** 仅时间线持有；按钮、清单或阅读器卸载不影响用户已发起的保存。 */
export function useDeliveryScope() {
  const scope = useMediaScope();
  const access = useMediaAccess();
  useLayoutEffect(() => () => scope.invalidate(), [scope, access]);
  return scope;
}

export function downloadBlocked(files: PublishedFilesView, id: string) {
  return files.active && (!files.activeKey || files.activeKey !== id && files.activeIntent !== "auto");
}

export function fileDownloadPending(files: PublishedFilesView, id: string, state: PublishedFileViewState | undefined, scope: MediaScope) {
  if (!files.download) return scope.pending(id) || files.activeKey === id && files.activeIntent === "download";
  if (state?.phase !== "opening" && state?.phase !== "reading") return false;
  return state.intent === "download" || files.activeKey === id && files.activeIntent === "download";
}

export function fileDownloadError(files: PublishedFilesView, id: string, state: PublishedFileViewState | undefined, scope: MediaScope) {
  if (state?.phase === "ready") return undefined;
  if (!files.download && scope.error(id)) return scope.error(id);
  if (state?.phase === "error" && state.error !== "cancelled" && state.intent === "download") return state.error ?? "io_error";
}

export function useFileDownloadStatus() {
  const { t, format } = useI18n();
  return (state: PublishedFileViewState | undefined, size: number | undefined, pending: boolean) => {
    switch (state?.intent === "download" ? state.stage : undefined) {
      case "waiting": return t.files.downloadWaiting;
      case "reconnecting": return t.files.downloadReconnecting;
      case "verifying": return t.files.downloadVerifying;
      case "saving": return t.files.downloadSaving;
      case "save_ready": return t.files.downloadSaveReady;
      case "handed_off": return t.files.downloadHandedOff;
    }
    if (!pending) return undefined;
    if (size === undefined) return t.files.fetching;
    const received = state?.receivedBytes ?? 0;
    const percent = size > 0 ? Math.min(100, Math.round(received / size * 100)) : 0;
    return t.files.downloadProgress(format.number(percent), format.number(received), format.number(size));
  };
}

export function acceptFileSave(event: MouseEvent<HTMLAnchorElement>, files: PublishedFilesView | null, token: object | undefined, id: string, url: string) {
  const latest = files?.getState(id);
  if (!files || token !== files.scopeToken || latest?.phase !== "ready" || latest.url !== url) { event.preventDefault(); return; }
  files.pin(id);
  files.handedOff?.(id, url);
  queueMicrotask(() => { if (token === files.scopeToken) files.unpin(id); });
}

export function FileDownloadButton({ file, files, name, pending, error, canFetch, className = "pwa-icon-button", named, saveLabel, downloadLabel, describedBy, savedId, saveFromPreview = true }: {
  file: FileSource; files: PublishedFilesView; name: string; pending: boolean; error?: string; canFetch: boolean;
  className?: string; named?: boolean; saveLabel?: string; downloadLabel?: string; describedBy?: string; savedId?: string; saveFromPreview?: boolean;
}) {
  const { t } = useI18n();
  const scope = useMediaScope();
  const id = savedId ?? fileKey(file);
  const state = files.getState(id);
  const token = files.scopeToken;
  const url = state?.phase === "ready" && (saveFromPreview || state.intent === "download") && state.url;
  const action = pending ? t.common.cancel : url ? saveLabel ?? t.files.save : error ? t.common.retry : downloadLabel ?? t.files.download;
  const label = named ? `${action} ${name}` : action;
  const attrs = { className, "aria-label": label, "aria-describedby": describedBy, title: label };
  if (pending) return <ActionIcon {...attrs} onClick={() => {
    if (token !== files.scopeToken) return;
    if (files.download) files.cancel(id, "card");
    else scope.cancel(files, id);
  }}><X size={20} aria-hidden="true" /></ActionIcon>;
  if (url) return <ActionIcon {...attrs} component="a" download={fileSaveName(name)} href={url}
    onClick={event => acceptFileSave(event, files, token, id, url)}><Download size={20} aria-hidden="true" /></ActionIcon>;
  if (!canFetch) return null;
  return <ActionIcon {...attrs} disabled={downloadBlocked(files, id)} onClick={() => {
    if (files.scopeToken === token) void scope.save(files, file);
  }}>{error ? <RefreshCw size={20} aria-hidden="true" /> : <Download size={20} aria-hidden="true" />}</ActionIcon>;
}

export function TemporaryFileRelease({ files, id, inline }: { files: PublishedFilesView; id: string; inline?: boolean }) {
  const { t } = useI18n();
  const state = files.getState(id);
  const { scopeToken } = files;
  if (!files.releaseTemporary || state?.phase !== "ready" || !state.temporary || !state.url) return null;
  const url = state.url;
  const release = () => {
    if (scopeToken !== files.scopeToken || files.getState(id)?.url !== url) return;
    files.releaseTemporary?.(id, url);
  };
  if (inline) return <span className="pwa-file-release-inline"><span>{t.files.downloadReleaseHint}</span>
    <button type="button" onClick={release}>{t.files.downloadRelease}</button></span>;
  return <div className="pwa-file-release"><span>{t.files.downloadReleaseHint}</span>
    <Button variant="transparent" onClick={release}>{t.files.downloadRelease}</Button></div>;
}

export function MediaDownload({ file, reader, list }: { file: PublishedFileDescriptor; reader?: boolean; list?: boolean }) {
  const { t } = useI18n();
  const files = usePublishedFilesView();
  const access = useMediaAccess();
  const scope = useMediaScope();
  if (!files || access === "blocked") return null;
  const id = file.publication_id;
  const state = files.getState(id);
  return <FileDownloadButton file={file} files={files} name={state?.fileName ?? file.file_name}
    pending={fileDownloadPending(files, id, state, scope)} error={fileDownloadError(files, id, state, scope)}
    canFetch={access === "online" && files.canFetch} named={list} saveLabel={reader || state?.stage ? t.files.save : t.files.download}
    downloadLabel={reader ? t.files.save : undefined}
    className={reader || list ? "pwa-icon-button" : "pwa-published-icon-action"} />;
}
