import { createContext, useContext, type ReactNode } from "react";
import type { FileReference } from "@pi-deck/protocol/session";
import type { FileReferenceSource } from "@/lib/pwa/file-source";
import { usePublishedFilesView } from "./published-files-context";
import { readerHasOverlay } from "./reader-shared";
import { useReaderTrigger } from "./reader-layout";
import { MOBILE_LAYOUT_QUERY } from "@/lib/ui/viewport-queries";
import { FileReferenceWaitContext } from "./file-reference-wait";

export const FileReferenceActions = createContext<{
  live: boolean;
  canOpen: () => boolean;
  onRead: (file: FileReferenceSource, trigger: HTMLButtonElement) => void;
} | null>(null);

export function FileReferenceLink({ reference, imageHint, videoHint, children, title }: { reference?: FileReference; imageHint?: boolean; videoHint?: boolean; children: ReactNode; title?: string }) {
  const files = usePublishedFilesView();
  const actions = useContext(FileReferenceActions);
  const workspace = useContext(FileReferenceWaitContext);
  const triggerProps = useReaderTrigger();
  if (!reference || !actions?.live || !files?.canFetch || !files.refreshReference) return <span title={title}>{children}</span>;

  const scope = files.scopeToken;
  const refresh = files.refreshReference;
  const open = (trigger: HTMLButtonElement) => {
    if (!actions.canOpen() || files.scopeToken !== scope || readerHasOverlay(null)
      || workspace?.blocked && window.matchMedia(MOBILE_LAYOUT_QUERY).matches) return;
    const file = { reference };
    // 控制器同步清掉上次结果、发布 opening；只在点击时打开阅读器，不等传输完成再抢焦点。
    void refresh(file, "view");
    actions.onRead(file, trigger);
  };
  return <button type="button" className="pwa-file-reference" data-reference-image-hint={imageHint || undefined} data-reference-video-hint={videoHint || undefined} title={title} {...triggerProps}
    onClick={event => open(event.currentTarget)}>{children}</button>;
}
