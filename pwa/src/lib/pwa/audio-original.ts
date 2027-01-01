import type { PublishedFileDescriptor } from '@pi-air/protocol/session';
import type { FileTransferCache } from './file-transfer-cache';
import type { FilePlayback } from './file-playback';
import type { FileTransferOptions, PublishedFileState } from './file-transfer-types';
import type { OriginalScope } from './original-cache';
import { loadOriginal } from './transfer-original';
import { copyCached, prepareTemporary } from './file-destination';

type AudioOrigin = {
  storage?: OriginalScope; urls: NonNullable<FileTransferOptions['URL']>; cache: FileTransferCache;
  current(): PublishedFileState | undefined; busy(): boolean; publish(entry: PublishedFileState): void;
};

/** 只消费正式校验过的完整缓存。另行下载的结果不能自动替代正在播放的流。 */
export function listenToOriginal(media: FilePlayback, file: PublishedFileDescriptor, origin: AudioOrigin) {
  const { storage, cache, current, urls, publish } = origin;
  const key = file.publication_id;
  return media.listen(async () => {
    const entry = current();
    if (entry?.current && entry.result) return { ...entry.current, sha256: entry.result.sha256, blob: entry.result.blob };
    return storage ? await loadOriginal(storage, file).catch(() => undefined) : undefined;
  }, async (original, signal) => {
    const prior = current();
    if (prior?.result) {
      if (prior.result.sha256 !== original.sha256 || prior.current?.preview.kind !== 'audio') return;
      cache.pin(key);
      return { url: prior.result.url, release: () => cache.unpin(key) };
    }
    const { blob, sha256 } = original;
    const lease = cache.playbackLease();
    if (!lease.reserve(blob.size)) {
      // 内存被其他待保存结果占满时，仍然使用已经固定的原件，不能从远端换取新版本。
      const target = await prepareTemporary(blob.size, signal);
      try {
        await copyCached(target, blob, signal);
        return await target.verify(sha256, original.mime_type);
      } catch (error) { await target.release(); throw error; }
    }
    try {
      const url = urls.createObjectURL(blob.slice(0, blob.size, original.mime_type));
      lease.commit(key, { blob, url, sha256 });
      lease.pin(key);
      return { url, release: () => lease.reset() };
    } catch (error) { lease.reset(); throw error; }
  }, ({ file_name, byte_length, mime_type, preview }) => {
    if (origin.busy() || current()?.result || current()?.intent === 'download') return;
    publish({ descriptor: file, current: { file_name, byte_length, mime_type, preview }, receivedBytes: 0,
      intent: 'view', phase: preview.kind === 'audio' ? 'idle' : 'manual' });
  });
}
