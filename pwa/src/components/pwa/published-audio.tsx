import { useLayoutEffect, useRef } from 'react';
import { useI18n } from '@/lib/i18n';
import type { PlaybackState } from '@/lib/pwa/file-playback';
import { claimMedia } from '@/lib/pwa/native-playback';
import { usePublishedFilesView } from './published-files-context';

/** 卡片重新归组时同一操作只保留一个播放器，旧节点的事件不能关闭后来的一次播放。 */
export function PublishedAudio({ id, name, stream }: { id: string; name: string; stream: PlaybackState }) {
  const { t } = useI18n();
  const files = usePublishedFilesView();
  const node = useRef<HTMLAudioElement>(null);
  const { playback, localUrl, error, stage } = stream;
  useLayoutEffect(() => {
    const element = node.current;
    if (!element) return;
    if (playback) return playback.attach(element);
    if (!localUrl) return;
    const release = claimMedia(element);
    element.src = localUrl;
    let current = true;
    queueMicrotask(() => { if (current) void element.play().catch(() => { /* 自动播放被拒绝时仍可用原生键操作。 */ }); });
    return () => {
      current = false;
      release();
      element.pause();
      element.removeAttribute('src');
      element.load();
    };
  }, [playback, localUrl]);
  const close = () => {
    if (files?.getState(id)?.stream === stream) files.closePlayback?.(id);
  };
  const status = error ? error === 'media_unavailable' ? t.files.mediaUnavailable : t.files.audioError
    : stage === 'reconnecting' ? t.files.downloadReconnecting : !localUrl && !playback ? t.files.preparingMedia : undefined;
  return <div className="pwa-published-audio">
    {status && <span role={error ? 'alert' : 'status'} className={error ? 'pwa-published-error' : 'pwa-published-meta'}>{status}</span>}
    {(localUrl || playback) && <audio ref={node} aria-label={name} controls onEnded={close}
      onError={event => { if (localUrl && event.currentTarget.error) files?.playbackFailed?.(id, localUrl); }} />}
  </div>;
}
