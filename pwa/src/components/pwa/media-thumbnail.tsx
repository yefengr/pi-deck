import { useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes } from "react";
import { Image as ImageIcon } from "lucide-react";
import type { PublishedFileDescriptor } from "@pi-air/protocol/session";
import { useI18n } from "@/lib/i18n";
import { mediaBusy, mediaInfo, useMediaScope } from "./media-delivery";
import type { PublishedFilesView, PublishedFileViewState } from "./published-files-context";
import { VideoCover } from "./video-cover";
import "./media-cards.css";

const SHORT_EXTENSION = /\.[a-z0-9]{1,8}$/i;

export function PublishedName({ name, id }: { name: string; id?: string }) {
  const extension = name.startsWith(".") ? "" : name.match(SHORT_EXTENSION)?.[0] ?? "";
  return <span id={id} className="pwa-published-name" title={name}>
    <span className="pwa-published-slot">{extension ? name.slice(0, -extension.length) : name}</span>
    {extension && <span className="pwa-published-extension">{extension}</span>}
  </span>;
}

export function publishedFileSize(size: number, format: (value: number) => string) {
  const unit = size < 1024 ? "B" : size < 1024 * 1024 ? "KiB" : "MiB";
  const value = unit === "B" ? size : Math.round(size / (unit === "KiB" ? 1024 : 1024 * 1024) * 10) / 10;
  return `${format(value)} ${unit}`;
}

export function publishedFileError(error: string, t: ReturnType<typeof useI18n>["t"]["files"]) {
  return error === "no_space" ? t.noMemory : error === "too_large" ? t.tooLarge
    : error === "not_available" || error === "permission_denied" ? t.unavailable : t.failed;
}

export function transferPercent(received: number, size: number) {
  return size > 0 ? Math.min(100, Math.round(received / size * 100)) : 0;
}

export function canOpenMedia(files: PublishedFilesView, id: string, canFetch: boolean) {
  const current = files.getState(id);
  return current?.phase === "ready" && !!current.url || canFetch && files.canFetch;
}

export type CardMediaInfo = NonNullable<ReturnType<typeof mediaInfo>>;

function useAutomaticImage(file: PublishedFileDescriptor, files: PublishedFilesView | null, state: PublishedFileViewState | undefined, enabled: boolean) {
  const scope = useMediaScope();
  const target = useRef<HTMLSpanElement>(null);
  const generation = useRef(0);
  const observation = useRef(false);
  const [visibility, setVisibility] = useState({ near: false });
  const [failure, setFailure] = useState<{ id: string; token: object }>();
  const id = file.publication_id;
  const token = files?.scopeToken;
  const active = files?.active;

  useLayoutEffect(() => () => { generation.current += 1; }, [id, token, enabled]);
  useEffect(() => {
    const element = target.current;
    if (!element || !enabled) return;
    const observer = new IntersectionObserver(entries => {
      observation.current = entries.some(entry => entry.isIntersecting);
      setVisibility({ near: observation.current });
    }, { rootMargin: "200px" });
    observer.observe(element);
    return () => { observation.current = false; observer.disconnect(); };
  }, [enabled]);

  useEffect(() => {
    if (files && state?.phase === "ready" && !scope.attempted(id)) scope.markAttempted(id);
  }, [files, id, scope, state?.phase]);

  useEffect(() => {
    if (!enabled || !visibility.near || !files || !token || active || scope.attempted(id) || state && state.phase !== "idle") return;
    const request = generation.current;
    const current = () => request === generation.current && files.scopeToken === token && target.current?.isConnected;
    let queued = true;
    void Promise.resolve().then(async () => {
      // 同一批 effect 中的其他缩略图可能刚占用通道。只记录实际发起的读取。
      if (!queued || !observation.current || !current() || !files.canFetch || files.active || scope.attempted(id)) return;
      const latest = files.getState(id);
      const info = mediaInfo(file, latest);
      if (latest && latest.phase !== "idle" || info?.kind !== "image" || info.manual) return;
      scope.markAttempted(id);
      await files.open(file, "auto");
    }).catch(() => { if (current()) setFailure({ id, token }); });
    return () => { queued = false; };
  }, [active, enabled, file, files, id, scope, state, token, visibility]);

  const autoError = failure && failure.token === token && failure.id === id ? "io_error" : undefined;
  return { target, autoError, scope, token };
}

export function MediaThumbnail({ file, files, state, info, canFetch, button, quiet = false, playable = !!button }: {
  file: PublishedFileDescriptor;
  files: PublishedFilesView | null;
  state?: PublishedFileViewState;
  info: CardMediaInfo;
  canFetch: boolean;
  button?: ButtonHTMLAttributes<HTMLButtonElement>;
  quiet?: boolean;
  playable?: boolean;
}) {
  const { t } = useI18n();
  const id = file.publication_id;
  const name = state?.fileName ?? file.file_name;
  const { target, autoError, scope, token } = useAutomaticImage(file, files, state, canFetch && info.kind === "image" && !info.manual);
  const [broken, setBroken] = useState<string>();
  const url = state?.phase === "ready" ? state.url : undefined;
  const busy = files && mediaBusy(files, id);
  const currentError = state?.phase === "error" && state.error !== "cancelled" ? state.error ?? "io_error" : undefined;
  const error = currentError ?? (!url ? autoError : undefined);
  const feedback = !playable ? t.files.offline : busy ? t.files.mediaBusy : url && broken === url ? t.files.decodeError
    : error ? publishedFileError(error, t.files)
    : info.manual ? t.files.largeImage : scope.attempted(id) && (!state || state.phase === "idle") ? t.files.reopenMedia : t.files.imagePending;

  if (info.kind === "video") return <span className="pwa-media-thumbnail" ref={target}>
    <VideoCover poster={state?.poster ?? file.poster} playable={playable && !busy} button={button} />
    {!quiet && (busy || !playable) ? <span className="pwa-media-overlay">{feedback}</span> : null}
  </span>;

  const imageError = error || url && url === broken;
  const body = url && url !== broken ? <img src={url} alt={quiet ? "" : name} onError={() => setBroken(url)} onLoad={event => {
    const { naturalWidth, naturalHeight } = event.currentTarget;
    if (files?.scopeToken === token && files?.getState(id)?.url === url && naturalWidth && naturalHeight) scope.decoded(id, naturalWidth, naturalHeight);
  }} /> : <><ImageIcon size={24} aria-hidden="true" />{!quiet ? <span className={imageError ? "pwa-published-error" : undefined}>{feedback}</span> : null}</>;
  const className = `${quiet ? "pwa-media-compact-image" : "pwa-published-image"}${url && url !== broken ? "" : " pwa-published-placeholder"}`;
  return <span className="pwa-media-thumbnail" ref={target}>
    {button ? <button {...button} type="button" className={className}>{body}</button> : <span className={className}>{body}</span>}
  </span>;
}
