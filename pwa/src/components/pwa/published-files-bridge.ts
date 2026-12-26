import type { FileTransferController, FileTransferSnapshot } from "@/lib/pwa/file-transfer";
import { fileKey } from "@/lib/pwa/file-source";
import type { PublishedFilesView } from "./published-files-context";

/** UI 只消费预览门面；缓冲、请求和 URL 的所有权仍归 controller。 */
export function publishedFilesView(controller: FileTransferController, _state: FileTransferSnapshot,
  canFetch: boolean, canFetchNow: () => boolean = () => canFetch, onReadingChange?: (reading: boolean) => void,
  canShowNow: () => boolean = () => true): PublishedFilesView {
  const canRequest = () => canShowNow() && canFetchNow();
  const canOpen = (descriptor: Parameters<PublishedFilesView["open"]>[0]) => canShowNow() && (canFetchNow()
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
        phase: entry.phase, receivedBytes: entry.receivedBytes,
        fileName: entry.current?.file_name, mimeType: entry.current?.mime_type,
        byteLength: entry.current?.byte_length, preview: entry.current?.preview,
        poster: entry.result?.poster, url: entry.result?.url, text: entry.result?.text, sha256: entry.result?.sha256, error: entry.error,
      };
    },
    open: (descriptor, intent) => canOpen(descriptor) ? controller.open(descriptor, intent) : Promise.resolve(),
    retry: (descriptor, intent) => canRequest() ? controller.retry(descriptor, intent) : Promise.resolve(),
    refreshReference: (source, intent) => canRequest() ? controller.retry(source, intent) : Promise.resolve(),
    touch: descriptor => { if (canOpen(descriptor)) void controller.open(descriptor, "view"); },
    cancel: (key, consumer) => { if (canRequest()) controller.cancel(key, consumer); },
    pin: (id) => { if (canShowNow()) controller.pin(id); },
    unpin: (id) => { if (canShowNow()) controller.unpin(id); },
  };
}
