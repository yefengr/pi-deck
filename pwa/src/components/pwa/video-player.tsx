import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AttachmentPreview } from "@pi-deck/protocol/session";
import { useI18n } from "@/lib/i18n";
import { fileSaveName } from "@/lib/pwa/file-preview";
import { captureVideoPoster } from "@/lib/pwa/video-preview";
import { usePublishedFilesView } from "./published-files-context";
import { VideoCover } from "./video-cover";
import { preserveReaderVideo } from "./reader-media";

/** Portal 目标和媒体元素随原件创建一次；换布局只迁移承载节点，不重新设置 src。 */
export function VideoPlayer({ target, url, name, id, sha256, poster }: {
  target: HTMLElement | null; url: string; name: string; id: string; sha256?: string; poster?: AttachmentPreview;
}) {
  const { t } = useI18n();
  const files = usePublishedFilesView();
  const [mount] = useState(() => {
    const node = document.createElement("div");
    node.className = "pwa-video-player";
    return node;
  });
  const video = useRef<HTMLVideoElement>(null);
  // 外层用实际 surface 和内容 ref 一起确认首次挂载；断点迁移时 target 可短暂为空。
  const [attached, setAttached] = useState(!!target);
  if (!attached && target) setAttached(true);
  const [failed, setFailed] = useState(false);
  const [visible, setVisible] = useState(false);
  const captured = useRef(false);
  useLayoutEffect(() => {
    if (!target?.isConnected || mount.parentNode === target) return;
    if (mount.isConnected && "moveBefore" in target && typeof target.moveBefore === "function") {
      target.moveBefore(mount, null);
      return;
    }
    const restore = preserveReaderVideo(mount);
    target.append(mount);
    if (restore) queueMicrotask(restore);
  }, [mount, target]);
  useLayoutEffect(() => () => mount.remove(), [mount]);
  useLayoutEffect(() => {
    const node = video.current;
    if (!node || failed || !attached) return;
    let current = true;
    node.src = url;
    queueMicrotask(() => {
      if (!current) return;
      void node.play().catch(error => {
        // 自动播放被拒绝时保留原生控件；仅明确的格式错误进入下载提示。
        if (current && error.name === "NotSupportedError") setFailed(true);
      });
    });
    return () => {
      current = false;
      node.pause();
      node.removeAttribute("src");
      node.load();
    };
  }, [url, failed, attached]);
  const playing = () => {
    const node = video.current;
    if (!node || captured.current || !files?.rememberPoster || !sha256 || !node.videoWidth || !node.videoHeight) return;
    captured.current = true;
    const scope = files.scopeToken;
    const duration = Math.round(node.duration * 1000);
    if (poster) {
      if (Number.isSafeInteger(duration) && duration > 0 && duration !== poster.duration_ms) {
        files.rememberPoster(id, scope, url, sha256, { ...poster, duration_ms: duration });
      }
      return;
    }
    void captureVideoPoster(node).then(frame => {
      if (frame && video.current === node) files.rememberPoster?.(id, scope, url, sha256, frame);
    }).catch(() => undefined);
  };
  return createPortal(failed ? <div className="pwa-file-feedback">
    <span role="status">{t.files.videoError}</span>
    <a href={url} download={fileSaveName(name)}>{t.files.downloadOriginal}</a>
  </div> : <>
    <video ref={video} controls playsInline aria-label={name} onPlaying={playing}
      onLoadedData={({ currentTarget }) => {
        if (currentTarget.videoWidth && currentTarget.videoHeight) setVisible(true);
        else setFailed(true);
      }} onError={() => setFailed(true)} />
    {!visible && <VideoCover poster={poster} />}
  </>, mount);
}
