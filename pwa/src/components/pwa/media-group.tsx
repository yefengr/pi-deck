import { useLayoutEffect, useRef, type MouseEvent, type PointerEvent } from "react";
import { UnstyledButton } from "@mantine/core";
import type { PublishedFileDescriptor } from "@pi-air/protocol/session";
import { useI18n } from "@/lib/i18n";
import { mediaLayout } from "@/lib/pwa/media-layout";
import { MediaCard } from "./media-card";
import { fileDownloadError, fileDownloadPending, mediaInfo, useFileDownloadStatus, useMediaAccess, useMediaScope } from "./media-delivery";
import { canOpenMedia, MediaThumbnail, PublishedName, publishedFileError, type CardMediaInfo } from "./media-thumbnail";
import { usePublishedFilesView, type PublishedFilesView, type PublishedFileViewState } from "./published-files-context";
import { useReaderTrigger } from "./reader-layout";
import { useMediaGeometry, useMediaSize } from "./use-media-size";

type GroupProps = {
  items: readonly { file: PublishedFileDescriptor; key: string }[];
  onOpen: (file: PublishedFileDescriptor, trigger: HTMLButtonElement, group: readonly PublishedFileDescriptor[]) => void;
  onList: (trigger: HTMLButtonElement, group: readonly PublishedFileDescriptor[]) => void;
};
type Member = GroupProps["items"][number] & { state?: PublishedFileViewState; info: CardMediaInfo };
const FIRST_HIDDEN_INDEX = 8;
const FOLD_AT = 10;

export function MediaGroup({ items, onOpen, onList }: GroupProps) {
  const access = useMediaAccess();
  const contextFiles = usePublishedFilesView();
  const files = access === "blocked" ? null : contextFiles;
  const members = files ? items.flatMap(item => {
    const state = files.getState(item.file.publication_id);
    const info = mediaInfo(item.file, state);
    return info ? [{ ...item, state, info }] : [];
  }) : [];
  const qualified = access === "retained" || files?.canFetch || members.some(item => item.state?.phase === "ready" || item.state?.stage !== undefined);
  if (files && qualified && items.length > 1 && members.length === items.length) return <MediaGrid items={members} files={files} online={access === "online"} onOpen={onOpen} onList={onList} />;
  return items.map(({ file, key }) => <StaticMember key={key} file={file} rowKey={key} />);
}

function StaticMember({ file, rowKey }: { file: PublishedFileDescriptor; rowKey: string }) {
  const { t } = useI18n();
  const info = mediaInfo(file);
  return info ? <MediaCard file={file} info={info} files={null} canFetch={false} onRead={() => {}} timelineKey={rowKey} />
    : <article className="pwa-card pwa-published-file" data-viewport-row={rowKey} data-publication-id={file.publication_id}>
      <div className="pwa-published-controls"><div className="pwa-published-row"><span className="pwa-published-info">
        <PublishedName name={file.file_name} /><span className="pwa-published-meta">{t.files.offline}</span>
      </span></div></div>
    </article>;
}

function buttonAt(target: EventTarget | null) {
  return target instanceof Element ? target.closest("button") : null;
}

function useMediaGroupPress() {
  const press = useRef<{ pointerId: number; target: HTMLButtonElement | null; valid: boolean } | null>(null);
  return {
    onPointerDownCapture(event: PointerEvent<HTMLElement>) {
      const target = buttonAt(event.target);
      press.current = { pointerId: event.pointerId, target, valid: !!target && event.isPrimary };
    },
    onPointerUpCapture(event: PointerEvent<HTMLElement>) {
      const start = press.current;
      if (!start || start.pointerId !== event.pointerId) return;
      // 触屏的隐式指针捕获使 event.target 仍是按下时的节点，不能用它判断重排后的落点。
      const hit = event.currentTarget.ownerDocument.elementFromPoint(event.clientX, event.clientY);
      start.valid &&= buttonAt(hit) === start.target;
    },
    onPointerCancelCapture(event: PointerEvent<HTMLElement>) {
      const start = press.current;
      if (start?.pointerId === event.pointerId) start.valid = false;
    },
    onClickCapture(event: MouseEvent<HTMLElement>) {
      const start = press.current;
      press.current = null;
      if (event.detail && start && (!start.valid || buttonAt(event.target) !== start.target)) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
  };
}

function MediaGrid({ items, files, online, onOpen, onList }: Omit<GroupProps, "items"> & { items: readonly Member[]; files: PublishedFilesView; online: boolean }) {
  const { t, format } = useI18n();
  const scope = useMediaScope();
  const downloadStatus = useFileDownloadStatus();
  const trigger = useReaderTrigger();
  const press = useMediaGroupPress();
  const { root, width, viewportHeight } = useMediaSize();
  const token = files.scopeToken;
  const group = items.map(item => item.file);
  const ids = group.map(file => file.publication_id);
  const keys = JSON.stringify(items.map(item => item.key));
  const expanded = ids.some(id => scope.expanded(id));
  const folded = !expanded && items.length >= FOLD_AT;
  const ratios = items.map(({ file, info, state }, index) =>
    // 第九格不是待加载视频：没有封面的情况下，展开占位使用中性的 1:1。
    folded && index === FIRST_HIDDEN_INDEX && info.kind === "video" && !info.known ? 1 : scope.ratio(file, state));
  const layout = width > 0 ? mediaLayout(ratios, width, viewportHeight, expanded) : null;
  const expand = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  const canFetch = online && files.canFetch;
  const images = items.filter(item => item.info.kind === "image").length;
  const pending = items.find(item => fileDownloadPending(files, item.file.publication_id, item.state, scope));
  const failed = items.find(item => fileDownloadError(files, item.file.publication_id, item.state, scope));
  const notice = pending ?? failed ?? items.find(item => item.state?.stage === "save_ready" || item.state?.stage === "handed_off");
  const error = notice && !pending ? fileDownloadError(files, notice.file.publication_id, notice.state, scope) : undefined;
  const status = notice && !error ? downloadStatus(notice.state, notice.state?.byteLength ?? notice.file.byte_length, !!pending) : undefined;
  useMediaGeometry(root, `${keys}:${layout?.width}:${layout?.height}:${JSON.stringify(layout?.tiles)}:${notice?.key}`);
  useLayoutEffect(() => {
    if (!expanded && returnFocus.current && expand.current) {
      returnFocus.current = false;
      expand.current.focus({ preventScroll: true });
    }
  }, [expanded, width]);

  const collapse = () => {
    returnFocus.current = true;
    scope.setExpanded(ids, false);
  };
  return <article ref={root} className="pwa-media-group" data-viewport-row={items[0].key} data-media-members={keys}
    data-media-publications={JSON.stringify(ids)} {...press}
    style={layout ? { width: layout.width } : undefined}>
    {layout ? <div className="pwa-media-grid" style={{ height: layout.height }}>
      {layout.tiles.map((tile, index) => {
        const item = items[index];
        const position = { left: tile.x, top: tile.y, width: tile.width, height: tile.height };
        if (tile.hidden) return <UnstyledButton key="expand" ref={expand} type="button" className="pwa-media-tile pwa-media-expand" style={position}
          data-media-expand="" aria-expanded={false} aria-label={t.files.expandMedia(tile.hidden)} onClick={() => scope.setExpanded(ids, true)}>+{format.number(tile.hidden)}</UnstyledButton>;
        const { file, state, info, key } = item;
        const id = file.publication_id;
        const name = state?.fileName ?? file.file_name;
        const label = info.kind === "image" ? t.files.viewImage : t.files.playVideo;
        const button = canFetch || state?.phase === "ready" && state.url ? {
          ...trigger, title: name, "aria-label": `${label} · ${name} · ${t.files.mediaPosition(index + 1, items.length)}`,
          onClick: (event: MouseEvent<HTMLButtonElement>) => {
            if (files.scopeToken !== token || !canOpenMedia(files, id, canFetch) || !mediaInfo(file, files.getState(id))) return;
            scope.markAttempted(id);
            onOpen(file, event.currentTarget, group);
          },
        } : undefined;
        return <div key={key} className="pwa-media-tile" style={position} data-publication-id={id} data-media-key={key}>
          <MediaThumbnail file={file} files={files} state={state} info={info} canFetch={canFetch} button={button} />
        </div>;
      })}
    </div> : null}
    <div className="pwa-media-summary">
      <div className="pwa-media-summary-text">
        <span>{t.files.mediaCount(images, items.length - images)}</span>
        {status ? <span role="status">{status}</span> : error ? <span className="pwa-published-error" role="alert">{publishedFileError(error, t.files)}</span> : null}
      </div>
      <UnstyledButton type="button" className="pwa-media-text-action" data-media-list="" aria-haspopup="dialog" onClick={event => {
        if (files.scopeToken === token) onList(event.currentTarget, group);
      }}>{t.files.fileList}</UnstyledButton>
    </div>
    {expanded && items.length >= FOLD_AT ? <UnstyledButton type="button" className="pwa-media-text-action" aria-expanded={true} onClick={collapse}>{t.files.collapseMedia}</UnstyledButton> : null}
  </article>;
}
