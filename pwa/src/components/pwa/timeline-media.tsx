import { useEffect, type ReactNode, type RefObject } from "react";
import { Modal } from "@mantine/core";
import type { PublishedFileDescriptor } from "@pi-air/protocol/session";
import { useI18n } from "@/lib/i18n";
import { specialRatio } from "@/lib/pwa/media-layout";
import type { PresentationEntry } from "@/lib/pwa/timeline-presentation";
import { MediaDownload, TemporaryFileRelease, fileDownloadError, fileDownloadPending, mediaInfo, useFileDownloadStatus, useMediaAccess, useMediaScope, type MediaScope } from "./media-delivery";
import { MediaGroup } from "./media-group";
import { publishedFileError, publishedFileSize } from "./media-thumbnail";
import { usePublishedFilesView, type PublishedFilesView } from "./published-files-context";
import { useReaderHistory } from "./use-reader-history";
import { readerFocusable } from "./reader-shared";
import "./timeline-media.css";

type File = PublishedFileDescriptor;
export type Delivery = { entry: PresentationEntry; file: File; segment: number };
type Group = readonly File[];
export type FileListSelection = { trigger: HTMLButtonElement; group: Group; token: object };

/** 先记录原时间线的缺口段号，再看交付序列；正文与工具不是分隔文件。 */
export function renderDeliveries(deliveries: readonly Delivery[], files: PublishedFilesView | null, scope: MediaScope,
  render: (entry: PresentationEntry) => ReactNode, onOpen: (file: File, trigger: HTMLButtonElement, group: Group) => void,
  onList: (trigger: HTMLButtonElement, group: Group) => void) {
  const rows: ReactNode[] = [];
  let run: Delivery[] = [];
  const flush = () => {
    if (run.length === 0) return;
    if (run.length === 1) rows.push(render(run[0]!.entry));
    else rows.push(<MediaGroup key={`media:${run[0]!.entry.key}`} items={run.map(({ entry, file }) => ({ key: entry.key, file }))}
      onOpen={onOpen} onList={onList} />);
    run = [];
  };
  for (const item of deliveries) {
    const state = files?.getState(item.file.publication_id);
    const info = mediaInfo(item.file, state);
    const eligible = files && info && !info.manual && !specialRatio(scope.ratio(item.file, state));
    if (!eligible || run[0]?.segment !== item.segment) flush();
    if (eligible) run.push(item);
    else rows.push(render(item.entry));
  }
  flush();
  return rows;
}

export function mediaFocusTarget(list: HTMLDivElement | null, id: string, preferList = false) {
  if (!list) return null;
  const item = list.querySelector<HTMLElement>(`[data-publication-id="${CSS.escape(id)}"]`);
  const group = item?.closest<HTMLElement>("[data-media-members]") ?? [...list.querySelectorAll<HTMLElement>("[data-media-publications]")]
    .find(row => (JSON.parse(row.dataset.mediaPublications!) as string[]).includes(id));
  if (group && preferList) return group.querySelector<HTMLButtonElement>("[data-media-list]");
  return (item?.matches("button") ? item : item?.querySelector<HTMLElement>("button, a"))
    ?? group?.querySelector<HTMLElement>("[data-media-expand], [data-media-list]") ?? null;
}

/** 轮末归集、补页和比例回填都可能换节点；仅补救被移除的交付入口，不抢走用户新焦点。 */
export function useDeliveryFocus(listRef: RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    let focus: { element: HTMLElement; id: string; list: boolean } | null = null;
    const remember = (event: FocusEvent) => {
      const element = event.target;
      focus = null;
      if (!(element instanceof HTMLElement) || !list.contains(element)) return;
      const id = element.closest<HTMLElement>("[data-publication-id]")?.dataset.publicationId ??
        JSON.parse(element.closest<HTMLElement>("[data-media-publications]")?.dataset.mediaPublications ?? "[]")[0];
      if (id) focus = { element, id, list: element.hasAttribute("data-media-list") };
    };
    const observer = new MutationObserver(() => {
      if (!focus || focus.element.isConnected) return;
      const old = focus;
      focus = null;
      if (document.activeElement !== document.body) return;
      const next = mediaFocusTarget(list, old.id, old.list);
      if (readerFocusable(next)) next.focus({ preventScroll: true });
    });
    document.addEventListener("focusin", remember);
    observer.observe(list, { childList: true, subtree: true });
    return () => { observer.disconnect(); document.removeEventListener("focusin", remember); };
  }, [listRef]);
}

export function MediaFileList({ group, opened, onClose, onExit }: {
  group: Group; opened: boolean; onClose: () => void; onExit: () => void;
}) {
  const { t, format } = useI18n();
  const files = usePublishedFilesView();
  const scope = useMediaScope();
  const access = useMediaAccess();
  const downloadStatus = useFileDownloadStatus();
  const { instant } = useReaderHistory({ opened, stateKey: "piAirMediaList", marker: true, onClose });
  return <Modal opened={opened} onClose={onClose} title={t.files.fileList} portalProps={{ target: ".pwa-root" }}
    returnFocus={false} inert={!opened} zIndex="var(--pwa-z-modal-top)" onExitTransitionEnd={onExit}
    transitionProps={instant ? { exitDuration: 0 } : undefined}
    classNames={{ content: "pwa-media-list", close: "pwa-icon-button" }} closeButtonProps={{ "aria-label": t.common.close }}>
    <ol>{group.map(file => {
      const id = file.publication_id;
      const state = files?.getState(id);
      const name = state?.fileName ?? file.file_name;
      const size = state?.byteLength ?? file.byte_length;
      const pending = !!files && fileDownloadPending(files, id, state, scope);
      const unavailable = access !== "online" || !files?.canFetch;
      const error = files ? fileDownloadError(files, id, state, scope) : undefined;
      const status = !error ? downloadStatus(state, size, pending) : undefined;
      return <li key={id} data-list-file={id}>
        <div><span>{name}</span>
          <div className="pwa-published-meta">{publishedFileSize(size, format.number)}
            {status ? <span role="status"> · {status}</span>
              : error ? <span className="pwa-published-error" role="alert"> · {publishedFileError(error, t.files)}</span>
              : unavailable && state?.phase !== "ready" ? ` · ${t.files.mediaOffline}` : null}
          </div>
          {files && <TemporaryFileRelease files={files} id={id} />}
        </div>
        <MediaDownload file={file} list />
      </li>;
    })}</ol>
  </Modal>;
}
