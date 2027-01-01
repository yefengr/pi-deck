import type { FileTransferController, FileTransferSnapshot } from "@/lib/pwa/file-transfer";
import { fileKey } from "@/lib/pwa/file-source";
import type { PublishedFilesView } from "./published-files-context";

/** UI 只消费预览门面；缓冲、请求和 URL 的所有权仍归 controller。 */
export function publishedFilesView(controller: FileTransferController, _state: FileTransferSnapshot,
  canFetch: boolean, canFetchNow: () => boolean = () => canFetch, onReadingChange?: (reading: boolean) => void,
  canShowNow: () => boolean = () => true, handingOff: () => boolean = () => false,
  workspaceVisible: () => boolean = () => true): PublishedFilesView {
  // 自动预取和迟到的异步回调不经过 DOM 输入拦截，发起新意图前也要查交接状态。
  const canRequest = () => !handingOff() && canShowNow() && canFetchNow();
  const canOpen = (descriptor: Parameters<PublishedFilesView["open"]>[0]) => !handingOff() && canShowNow() && (canFetchNow()
    || !("reference" in descriptor) && controller.snapshot().files.get(fileKey(descriptor))?.phase === "ready");
  return {
    get scopeToken() { return controller.snapshot().scopeToken; },
    canFetch, onReadingChange,
    get active() { return canShowNow() && controller.snapshot().active; },
    get activeKey() { return canShowNow() ? controller.snapshot().activeKey : undefined; },
    get activeIntent() { return canShowNow() ? controller.snapshot().activeIntent : undefined; },
    rememberPoster: (id, scope, url, sha256, poster) => {
      if (canShowNow()) controller.rememberPoster(id, scope, url, sha256, poster);
    },
    getState: (id) => {
      const entry = canShowNow() ? controller.snapshot().files.get(id) : undefined;
      if (!entry) return undefined;
      return {
        phase: entry.phase, intent: entry.intent, stage: entry.stage, receivedBytes: entry.receivedBytes,
        stream: controller.playback(id),
        fileName: entry.current?.file_name, mimeType: entry.current?.mime_type,
        byteLength: entry.current?.byte_length, preview: entry.current?.preview,
        temporary: entry.result?.temporary, poster: entry.result?.poster ?? entry.streamPoster, url: entry.result?.url, text: entry.result?.text, sha256: entry.result?.sha256, error: entry.error,
      };
    },
    open: (descriptor, intent) => canOpen(descriptor) ? controller.open(descriptor, intent) : Promise.resolve(),
    retry: (descriptor, intent) => canRequest() ? controller.retry(descriptor, intent) : Promise.resolve(),
    refreshReference: (source, intent) => canRequest() ? controller.retry(source, intent) : Promise.resolve(),
    touch: descriptor => { if (canOpen(descriptor)) void controller.open(descriptor, "view"); },
    cancel: (key, consumer) => { if (canShowNow()) controller.cancel(key, consumer); },
    pin: (id) => { if (canShowNow()) controller.pin(id); },
    listen: file => { if (canOpen(file)) controller.listen(file); },
    closePlayback: id => { if (canShowNow()) controller.stopMedia(id); },
    playbackFailed: (id, url) => { if (canShowNow()) controller.playbackFailed(id, url); },
    // 设置页覆盖工作区但不改变选中会话。完成时再检查，避免在设置页触发保存。
    download: (file, consumer) => canRequest() ? controller.download(file, () => workspaceVisible() && canShowNow(), consumer) : Promise.resolve(),
    handedOff: (id, url) => { if (canShowNow()) controller.handedOff(id, url); },
    releaseTemporary: (id, url) => { if (canShowNow()) controller.releaseTemporary(id, url); },
    savedCopies: id => canShowNow() ? controller.savedCopies(id) : [],
    unpin: (id) => { if (canShowNow()) controller.unpin(id); },
  };
}
