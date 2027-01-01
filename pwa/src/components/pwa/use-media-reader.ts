import { useLayoutEffect, useRef, useState } from "react";
import type { PublishedFileDescriptor } from "@pi-air/protocol/session";
import { mediaBusy, mediaInfo, useMediaAccess, useMediaScope } from "./media-delivery";
import { usePublishedFilesView, type PublishedFilesView, type PublishedFileViewState } from "./published-files-context";
import type { MediaStep } from "./media-swipe";

type Selection = { file: PublishedFileDescriptor; activated: boolean; first: boolean };
type Lease = { files: PublishedFilesView; scope: object; id: string; pinned: boolean };

export function mediaVideoUrl(state: PublishedFileViewState | undefined) {
  if (state?.stream) return state.stream.playback?.url;
  return state?.phase === "ready" && state.preview?.kind === "video" && state.mimeType === "video/mp4" ? state.url : undefined;
}

function available(files: PublishedFilesView, id: string, access: ReturnType<typeof useMediaAccess>) {
  const state = files.getState(id);
  return access === "retained" && state?.phase !== "ready" && !state?.stream ? undefined : state;
}

function hold(lease: Lease) {
  if (lease.pinned) return;
  lease.pinned = true;
  lease.files.pin(lease.id);
}

function unhold(lease: Lease) {
  if (!lease.pinned || lease.files.scopeToken !== lease.scope) return;
  lease.pinned = false;
  lease.files.unpin(lease.id);
}

function cancel(lease: Lease | null) {
  if (lease && lease.files.scopeToken === lease.scope) lease.files.cancel(lease.id, "reader");
}

function release(lease: Lease | null) {
  if (lease) unhold(lease);
  cancel(lease);
}

export function useMediaReader(initial: PublishedFileDescriptor, media: readonly PublishedFileDescriptor[], opened: boolean, closing: boolean,
  onChange?: (file: PublishedFileDescriptor) => void) {
  const files = usePublishedFilesView();
  const access = useMediaAccess();
  const scope = useMediaScope();
  const [origin] = useState(() => ({ scope: files?.scopeToken, items: [...media] }));
  const valid = !!files && files.scopeToken === origin.scope && access !== "blocked";
  const [selection, setSelection] = useState<Selection>(() => {
    const id = initial.publication_id;
    const state = valid ? available(files, id, access) : undefined;
    const activated = mediaInfo(initial, state)?.kind === "video" && (state?.phase === "ready"
      || valid && access === "online" && files.canFetch && !mediaBusy(files, id));
    return { file: initial, activated, first: true };
  });
  const current = useRef(selection);
  const lease = useRef<Lease | null>(null);
  const [exitState, setExitState] = useState<PublishedFileViewState>();
  const [dismissed, setDismissed] = useState(false);
  const dismissedNow = useRef(false);
  const id = selection.file.publication_id;
  const state = valid ? exitState ?? available(files, id, access) : undefined;
  const info = valid ? mediaInfo(selection.file, state) : null;
  const canFetch = valid && access === "online" && files.canFetch;
  const busy = canFetch && mediaBusy(files, id);
  const retryBusy = canFetch && files.activeIntent === "download" && files.activeKey !== id;
  const index = origin.items.findIndex(file => file.publication_id === id);

  // 首次 view 来自调用方。阅读器接过它的消费意图，不重复发起读取。
  useLayoutEffect(() => {
    current.current = selection;
    if (!valid || closing || dismissed) return;
    if (!lease.current) lease.current = { files, id, scope: files.scopeToken, pinned: false };
    const active = lease.current;
    active.files = files;
    if (info?.kind === "image" || selection.activated) hold(active);
    else unhold(active);
  });
  useLayoutEffect(() => {
    if (valid && !closing && !dismissed) return;
    const previous = lease.current;
    // 就绪原件仍在绘制回源动画，卸载时再解锁。未完成的读取应立即退订。
    if (valid && previous?.files.getState(previous.id)?.phase === "ready" && !previous.files.getState(previous.id)?.stream) return;
    lease.current = null;
    release(previous);
  }, [valid, closing, dismissed]);
  useLayoutEffect(() => () => {
    const previous = lease.current;
    lease.current = null;
    if (!previous) return;
    unhold(previous);
    // StrictMode 会在同一轮重新接管首次 view；真实卸载才撤销 reader 消费。
    queueMicrotask(() => {
      const state = previous.files.getState(previous.id);
      if (!lease.current && (state?.stream || state?.phase !== 'ready')) cancel(previous);
    });
  }, []);

  // 失联后未就绪的视频必须再次主动播放，不能由后来的下载或重连自动挂载播放器。
  if (selection.activated && !closing && !dismissed && !state?.stream && (!canFetch && state?.phase !== "ready"
    || state?.phase === "error" || state?.preview && info?.kind !== "video")) {
    setSelection({ ...selection, activated: false });
  }

  const acquire = (file: PublishedFileDescriptor, force: boolean) => {
    const key = file.publication_id;
    if (!canFetch || files.scopeToken !== origin.scope || dismissedNow.current) return;
    if (mediaInfo(file, files.getState(key))?.kind === "image") scope.markAttempted(key);
    if (mediaBusy(files, key) || force && files.activeIntent === "download" && files.activeKey !== key) return;
    void (force && files.retry ? files.retry(file, "view") : files.open(file, "view")).catch(() => undefined);
  };
  const step = (direction: MediaStep) => {
    if (!valid || !opened || closing || dismissedNow.current || files.scopeToken !== origin.scope) return;
    const position = origin.items.findIndex(file => file.publication_id === current.current.file.publication_id);
    const next = position >= 0 ? origin.items[position + direction] : undefined;
    if (!next) return;
    const previous = lease.current;
    lease.current = null;
    release(previous);
    const selection = { file: next, activated: false, first: false };
    current.current = selection;
    const key = next.publication_id;
    const nextState = available(files, key, access);
    const active = { files, id: key, scope: files.scopeToken, pinned: false };
    lease.current = active;
    const kind = mediaInfo(next, nextState)?.kind;
    if (kind === "image") hold(active);
    setSelection(selection);
    onChange?.(next);
    if (kind === "image" && nextState?.phase !== "ready") acquire(next, false);
  };
  const play = () => {
    if (!valid || !opened || closing || dismissedNow.current || files.scopeToken !== origin.scope || current.current !== selection) return;
    const latest = available(files, id, access);
    if (mediaInfo(selection.file, latest)?.kind !== "video") return;
    const ready = mediaVideoUrl(latest);
    if (!ready && (!canFetch || mediaBusy(files, id))) return;
    const active = lease.current;
    if (active) hold(active);
    const next = { ...selection, activated: true };
    current.current = next;
    setSelection(next);
    if (!ready) acquire(selection.file, false);
  };
  const retry = (force = false) => {
    if (!opened || closing || current.current !== selection) return;
    if (info?.kind === "video") play();
    else if (info?.kind === "image") acquire(selection.file, force);
  };
  const dismiss = () => {
    if (dismissedNow.current) return;
    dismissedNow.current = true;
    // 视频关闭后立即停播，退场只用封面；同步交还预算给同一轮点击的下载。
    if (info?.kind === "video" && lease.current) unhold(lease.current);
    setDismissed(true);
    setExitState(state);
  };
  return { valid, scope, canFetch, busy, retryBusy, selection, step, index, total: origin.items.length, state, info, play, retry, dismiss, dismissed };
}
