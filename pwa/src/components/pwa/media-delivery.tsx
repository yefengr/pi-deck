import { createContext, useContext, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { ActionIcon } from "@mantine/core";
import { Download, RefreshCw, X } from "lucide-react";
import { FILE_AUTO_IMAGE_BYTES, type PublishedFileDescriptor } from "@pi-air/protocol/session";
import { useI18n } from "@/lib/i18n";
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
  async save(files: PublishedFilesView, file: PublishedFileDescriptor) {
    const id = file.publication_id;
    if (this.pending(id) || !files.canFetch || downloadBlocked(files, id)) return;
    const token = files.scopeToken;
    const request = {};
    const current = () => this.saves.get(id) === request && token === files.scopeToken;
    this.saves.set(id, request);
    this.markAttempted(id);
    this.failures.delete(id);
    this.changed();
    try {
      await files.open(file, "download");
      if (!current()) return;
      const result = files.getState(id);
      if (result?.phase === "error" && result.error !== "cancelled") this.failures.set(id, result.error ?? "io_error");
      if (result?.phase !== "ready" || !result.url) return;
      const link = document.createElement("a");
      link.download = fileSaveName(result.fileName ?? file.file_name);
      link.href = result.url;
      files.pin(id);
      try { link.click(); }
      finally { if (token === files.scopeToken) files.unpin(id); }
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

export function MediaDownload({ file, reader, list }: { file: PublishedFileDescriptor; reader?: boolean; list?: boolean }) {
  const { t } = useI18n();
  const files = usePublishedFilesView();
  const access = useMediaAccess();
  const scope = useMediaScope();
  if (!files || access === "blocked") return null;
  const id = file.publication_id;
  const state = files.getState(id);
  const name = state?.fileName ?? file.file_name;
  const token = files.scopeToken;
  const pending = scope.pending(id);
  const url = state?.phase === "ready" && state.url;
  const retry = !url && scope.error(id);
  const action = pending ? t.common.cancel : retry ? t.common.retry : reader ? t.files.save : t.files.download;
  const label = list ? `${action} ${name}` : action;
  const attrs = { className: reader || list ? "pwa-icon-button" : "pwa-published-icon-action", "aria-label": label, title: label };
  if (pending) return <ActionIcon {...attrs} onClick={() => { if (token === files.scopeToken) scope.cancel(files, id); }}><X size={20} /></ActionIcon>;
  if (url) return <ActionIcon {...attrs} component="a" download={fileSaveName(name)} href={url} onClick={event => {
    if (token !== files.scopeToken || files.getState(id)?.url !== url) { event.preventDefault(); return; }
    files.pin(id);
    queueMicrotask(() => { if (token === files.scopeToken) files.unpin(id); });
  }}><Download size={20} /></ActionIcon>;
  if (access !== "online" || !files.canFetch) return null;
  return <ActionIcon {...attrs} disabled={downloadBlocked(files, id)} onClick={() => {
    if (files.scopeToken === token) void scope.save(files, file);
  }}>{retry ? <RefreshCw size={20} /> : <Download size={20} />}</ActionIcon>;
}
