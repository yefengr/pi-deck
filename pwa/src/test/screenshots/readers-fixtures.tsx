import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ATTACHMENT_METADATA_TYPE, PUBLISHED_FILE_TYPE, type AttachmentPreview, type JsonValue, type PublishedFileDescriptor } from "@pi-deck/protocol/session";
import { MessageComposer, ReadOnlyComposer } from "@/components/pwa/message-composer";
import { MessageList } from "@/components/pwa/message-list";
import { PublishedFilesProvider, type PublishedFilesView, type PublishedFileViewState } from "@/components/pwa/published-files-context";
import { PwaWorkspaceLayout } from "@/components/pwa/pwa-workspace-layout";
import { ToolDetailsProvider } from "@/components/pwa/tool-details-context";
import { TimelineWorkspace } from "@/components/pwa/workspace-content";
import { cwdName, displayDevice, type WorkspaceNavigationProps } from "@/components/pwa/workspace-view";
import { createGalleryAssets, GALLERY_FILES, GALLERY_MODELS, galleryItems } from "@/dev/ui-state-fixtures";
import { GALLERY_DEVICES, GALLERY_ENDPOINTS, GALLERY_HISTORY, gallerySessions } from "@/dev/ui-state-shell-fixtures";
import { useGalleryToolDetails, type GalleryDetailsReply } from "@/dev/ui-state-tool-details";
import { useI18n } from "@/lib/i18n";
import type { TimelineEvent } from "@/lib/pi-deck/protocol-v2/schema";
import { fileKey } from "@/lib/pwa/file-source";
import { useSettingsRoute } from "@/lib/pwa/settings-route";
import { projectAttachmentMetadata } from "@/lib/pwa/timeline-attachments";
import type { TimelineViewItem } from "@/lib/pwa/timeline-runtime";
import { useTimelineViewport } from "@/lib/pwa/use-timeline-viewport";

export const readerEventBase = {
  session_id: "reader-scenes",
  leaf_id: "leaf",
  group_id: "reader-scenes-turn",
  timestamp: Date.UTC(2026, 11, 4, 10, 24),
};

export function timelineItem(event: TimelineEvent): TimelineViewItem {
  return { kind: "event", event };
}

export function publicationEvent(file: PublishedFileDescriptor): TimelineEvent & { kind: "custom" } {
  const { publication_id, ...data } = file;
  return {
    ...readerEventBase,
    kind: "custom",
    event_id: publication_id,
    truncated: false,
    payload: { custom_type: PUBLISHED_FILE_TYPE, data },
  };
}

export const verificationGuide = `# 工作区导航验收指南

本次调整让桌面侧栏和移动导航抽屉共享项目排序。切换设备时恢复上次选择，离线会话保留只读入口。

## 覆盖范围

| 场景 | 桌面 | 移动端 |
| --- | --- | --- |
| 最近项目 | 侧栏顶部 | 抽屉顶部 |
| 离线历史 | 只读 | 只读 |
| 返回会话 | 保留滚动位置 | 保留滚动位置 |

## 本地验证

在仓库根目录运行定向测试：

\`\`\`bash
pnpm --filter pwa test:component:workspace
pnpm --filter pwa test:unit
\`\`\`

### 核对滚动位置

1. 在会话向上滚动，记下屏幕第一条消息。
2. 切换到另一个项目，再回到原会话。
3. 第一条可见消息应保持不变。

## 回归观察

- 桌面侧栏保持原来的宽度。
- 窄屏抽屉关闭后，焦点返回导航按钮。
`;

export const verificationSource = `export const workspaceNavigation = {
  desktop: "sidebar",
  mobile: "drawer",
  history: "readonly",
} as const;

// 记住最近进入的项目，离线时仍可查看历史。
export function selectProject(ids: string[], recent?: string) {
  if (recent && ids.includes(recent)) return recent;
  return ids[0] ?? null;
}
`;

export const navigationDiff = `--- a/src/workspace/navigation.ts
+++ b/src/workspace/navigation.ts
@@ -8,5 +8,7 @@
 function selectProject(ids: string[], recent?: string) {
-  return ids[0] ?? null;
+  if (recent && ids.includes(recent)) return recent;
+  return ids[0] ?? null;
 }
\x20
-export const historyMode = "hidden";
+// 离线历史保持只读。
+export const historyMode = "readonly";
`;

export const verificationLog = `✓ 设备切换后恢复最近项目
✓ 移动导航抽屉关闭后恢复焦点
✓ 离线历史不触发会话重启
✓ 返回会话时恢复滚动位置

Test Files  3 passed (3)
     Tests  12 passed (12)
`;

export const verificationNotes = `工作区导航 · 验收记录

桌面侧栏：历史会话保持只读。
手机抽屉：关闭时焦点返回导航按钮。
切换项目：恢复最近一次选择。
返回会话：保持原阅读位置。

待复核：在实际手机上核对系统返回手势。`;

export function assistantText(text: string, id = "answer"): TimelineViewItem {
  return timelineItem({ ...readerEventBase, event_id: id, kind: "assistant", status: "complete", blocks: [{ type: "text", text }] });
}

export function toolResult(tool: string, args: Record<string, JsonValue>, output: string, details?: Record<string, JsonValue>): TimelineViewItem {
  return timelineItem({
    ...readerEventBase, event_id: tool, kind: "tool", tool_call_id: tool, tool, args, status: "complete", truncated: false,
    result: { content: [{ type: "text", text: output }], ...(details ? { details } : {}) },
  });
}

export function publishedText(id: string, name: string, text: string): PublishedFileDescriptor {
  return { publication_id: id, file_name: name, mime_type: "text/plain", byte_length: new TextEncoder().encode(text).length, tool_call_id: "publish" };
}

export const publishedCode = publishedText("code", "navigation.ts", verificationSource);
export const publishedNotes = publishedText("checks", "验收记录.txt", verificationNotes);
export const [publishedMarkdown, publishedImage, publishedWaiting, publishedError] = GALLERY_FILES;
export const sentAttachmentItems = galleryItems("files", false).filter(item => item.kind === "event" && item.event.event_id.startsWith("sent-"));

export const thoughtItems = [assistantText("我先核对桌面与移动端的会话导航。"), timelineItem({
  ...readerEventBase, event_id: "thought", kind: "assistant", status: "complete", blocks: [{ type: "thinking",
    text: "**先梳理导航状态**\n\n桌面侧栏和移动抽屉应共享项目顺序，不各自存一份。\n\n**保留阅读位置**\n\n切换项目后回到原会话，先恢复首条可见消息。历史记录继续保持只读，不自动启动 Pi。" }],
})];

function useAttachmentThumbnail(items: TimelineViewItem[]) {
  const [preview, setPreview] = useState<AttachmentPreview>();
  useLayoutEffect(() => {
    if (items !== sentAttachmentItems) return;
    const assets = createGalleryAssets();
    const image = new Image();
    image.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = 96;
      canvas.height = 60;
      canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
      const data = canvas.toDataURL("image/jpeg").split(",")[1];
      setPreview({ mime_type: "image/jpeg", data, byte_length: atob(data).length, width: canvas.width, height: canvas.height });
    };
    image.src = assets.ready("picture").url!;
    return () => { image.onload = null; assets.dispose(); };
  }, [items]);
  return useMemo(() => !preview ? items : items.map(item => {
    if (item.kind !== "event" || item.event.kind !== "custom" || item.event.event_id !== "sent-meta") return item;
    const { event } = item;
    const metadata = projectAttachmentMetadata(items).requests.values().next().value;
    if (!metadata) return item;
    const attachments = metadata.attachments.map(attachment => attachment.mime_type.startsWith("image/") ? { ...attachment, preview } : attachment);
    return timelineItem({ ...event, payload: { custom_type: ATTACHMENT_METADATA_TYPE, data: { ...metadata, attachments } } });
  }), [items, preview]);
}

const NOOP = () => {};
const computer = GALLERY_DEVICES[0];
const offlineComputer = GALLERY_DEVICES[1];
const title = "工作区导航验收";
const endpoint = { ...GALLERY_ENDPOINTS[0], name: title, working: false };
const history = GALLERY_HISTORY[0];
const sessions = gallerySessions(GALLERY_DEVICES, [endpoint, ...GALLERY_ENDPOINTS.slice(1)]);

function readerNavigation(online: boolean): WorkspaceNavigationProps {
  return {
    devices: GALLERY_DEVICES,
    pairingPresence: {
      [computer.id]: { status: "online", onlineEndpoints: GALLERY_ENDPOINTS.length, totalEndpoints: GALLERY_ENDPOINTS.length },
      [offlineComputer.id]: { status: "offline", onlineEndpoints: 0, totalEndpoints: 0 },
    },
    onPair: NOOP, onSettings: NOOP, onRename: NOOP, onRemove: NOOP,
    chat: {
      sessions, selectedKey: online ? endpoint.id : history.id,
      computerFilter: { deviceId: null, onChange: NOOP },
      busy: false,
      onNew: NOOP, onRefresh: NOOP, onSelect: NOOP,
    },
  };
}

export const referenceArchiveName = "验收材料.zip";
// 内含 checklist.txt 的小型 ZIP；元数据的大小按原件字节数计算。
const archiveBytes = "UEsDBBQAAAAAAAAAIQCj88XZJQAAACUAAAANAAAAY2hlY2tsaXN0LnR4dFdvcmtzcGFjZSBuYXZpZ2F0aW9uIGNoZWNrczogcGFzc2VkLgpQSwECFAMUAAAAAAAAACEAo/PF2SUAAAAlAAAADQAAAAAAAAAAAAAAgAEAAAAAY2hlY2tsaXN0LnR4dFBLBQYAAAAAAQABADsAAABQAAAAAAA=";
const archiveBlob = new Blob([Uint8Array.from(atob(archiveBytes), char => char.charCodeAt(0))], { type: "application/zip" });
const archiveMetadata = { fileName: referenceArchiveName, mimeType: archiveBlob.type, byteLength: archiveBlob.size, preview: { kind: "none" } } as const;

type ReaderFileMode = "ready" | "offline" | "states" | "references";

function ReaderFiles({ children, mode }: { children: ReactNode; mode: ReaderFileMode }) {
  const [scopeToken] = useState(() => ({}));
  const archiveUrl = useRef<string | undefined>(undefined);
  const [files, setFiles] = useState(() => new Map<string, PublishedFileViewState>(mode === "states" ? [
    [publishedWaiting.publication_id, { phase: "reading", byteLength: publishedWaiting.byte_length, receivedBytes: publishedWaiting.byte_length / 2 }],
    [publishedError.publication_id, { phase: "error", receivedBytes: 0, error: "not_available" }],
  ] : []));
  useEffect(() => {
    if (mode === "references") return () => {
      if (archiveUrl.current) URL.revokeObjectURL(archiveUrl.current);
      archiveUrl.current = undefined;
    };
    if (mode !== "ready") return;
    let active = true;
    let dispose: (() => void) | undefined;
    // 发布图片夹具含文字；主题和字体就绪后再创建原件。
    void document.fonts.ready.then(() => {
      if (!active) return;
      const gallery = createGalleryAssets();
      const texts = [[publishedCode, verificationSource], [publishedNotes, verificationNotes]] as const;
      const states = new Map<string, PublishedFileViewState>([
        [publishedMarkdown.publication_id, gallery.ready("notes")],
        [publishedImage.publication_id, gallery.ready("picture")],
      ]);
      const urls = texts.map(([file, text]) => {
        const url = URL.createObjectURL(new Blob([text], { type: file.mime_type }));
        states.set(file.publication_id, { phase: "ready", receivedBytes: file.byte_length, preview: { kind: "text" }, text, url });
        return url;
      });
      dispose = () => { gallery.dispose(); urls.forEach(url => URL.revokeObjectURL(url)); };
      setFiles(states);
    });
    return () => { active = false; dispose?.(); };
  }, [mode]);
  const view = useMemo<PublishedFilesView>(() => ({
    scopeToken, canFetch: mode !== "offline", active: false, getState: id => files.get(id),
    refreshReference: async (file, intent) => {
      const id = fileKey(file);
      const { event_id } = file.reference;
      if (event_id === "loading" || event_id === "metadata" || event_id === "image-loading") {
        files.set(id, event_id === "loading" ? { phase: "reading", preview: { kind: "text" }, receivedBytes: 0 } : { phase: "opening", receivedBytes: 0 });
        setFiles(new Map(files));
        return new Promise<void>(() => {});
      }
      if (event_id === "missing") files.set(id, { phase: "error", error: "not_available", receivedBytes: 0 });
      else if (event_id === "archive") {
        if (intent === "download") {
          const url = (archiveUrl.current ??= URL.createObjectURL(archiveBlob));
          files.set(id, { ...archiveMetadata, phase: "ready", receivedBytes: archiveBlob.size, url });
        } else {
          files.set(id, { ...archiveMetadata, phase: "manual", receivedBytes: 0 });
        }
      } else {
        const source = files.get(publishedCode.publication_id);
        if (!source) throw new Error("示例文件尚未就绪");
        files.set(id, { ...source, fileName: publishedCode.file_name, mimeType: publishedCode.mime_type, byteLength: publishedCode.byte_length });
      }
      setFiles(new Map(files));
    },
    open: async (file, intent) => {
      if (intent === "download" && "publication_id" in file) {
        const failed = file.publication_id === "missing-archive";
        files.set(file.publication_id, failed ? { phase: "error", receivedBytes: 0, error: "not_available" }
          : { phase: "reading", receivedBytes: file.byte_length / 2, byteLength: file.byte_length });
        setFiles(new Map(files));
        if (!failed) return new Promise<void>(() => {});
        return;
      }
      // 已发送附件只在点击后取得现成内存内容，模拟原件状态交接，不下载任何文件。
      if (intent !== "view" || !("attachment_id" in file)) return;
      const source = files.get(file.mime_type.startsWith("image/") ? publishedImage.publication_id : publishedMarkdown.publication_id);
      if (source) { files.set(fileKey(file), source); setFiles(new Map(files)); }
    },
    cancel: NOOP, pin: NOOP, unpin: NOOP,
  }), [scopeToken, mode, files]);
  return <PublishedFilesProvider value={view}>{children}</PublishedFilesProvider>;
}

export type ReaderSceneOptions = {
  items: TimelineViewItem[];
  running?: boolean;
  detailsReply?: GalleryDetailsReply;
  files?: ReaderFileMode;
};

export function ReaderWorkspace({ items: initialItems, running = false, detailsReply, files }: ReaderSceneOptions) {
  const { t } = useI18n();
  const { route, openSettings, closeSettings } = useSettingsRoute();
  const items = useAttachmentThumbnail(initialItems);
  const viewport = useTimelineViewport(items);
  const sourceKey = "reader-screenshot";
  const details = useGalleryToolDetails(sourceKey);
  const { reply, setReply } = details;
  useLayoutEffect(() => { if (detailsReply && reply !== detailsReply) setReply(detailsReply); }, [detailsReply, reply, setReply]);
  const [draft, setDraft] = useState("");
  const online = files !== "offline";
  const timeline = <ToolDetailsProvider value={details.view}>
    <MessageList items={items} sourceKey={sourceKey} hasEarlier={false} running={running} isLive={online}
      listRef={viewport.messageListRef} bottomSentinelRef={viewport.bottomSentinelRef}
      onScroll={viewport.handleScroll} onReadingChange={viewport.setReadingDetails} />
  </ToolDetailsProvider>;
  const titleContext = [displayDevice(computer), online ? cwdName(endpoint.cwd) : undefined].filter(Boolean).join(" · ");
  const footer = online ? <MessageComposer attachments={[]} canAttach sendingAttachments={false} isOnline isWorking={running} stopping={false}
    draft={draft} onDraftChange={setDraft} onSend={NOOP} onStop={NOOP} onAddFiles={NOOP} onRemoveAttachment={NOOP} onRetryAttachment={NOOP}
    commandModels={GALLERY_MODELS} commandCurrentModel={GALLERY_MODELS[0]} commandCurrentModelFallback={null}
    commandThinking="medium" commandPendingAction={null} onCompactSession={NOOP}
    onSetModel={NOOP} onSetThinking={NOOP} onCommandsOpen={NOOP} />
    : <ReadOnlyComposer notice={t.workspace.readOnlyNote} modelName={history.model ?? null} thinking="medium" />;
  return <PwaWorkspaceLayout navigation={readerNavigation(online)} titleBar={{
    title: online ? title : history.name ?? title, prefix: titleContext, showTitle: true,
    statusLabel: online ? undefined : t.chat.readOnly,
  }}
    sessionStatus={online ? { title, view: { kind: "ready", status: {
      context: { tokens: 84_000, window: 200_000, auto_compact: true, level: "normal" },
      usage: { input: 121_000, output: 4_800, cache_read: 84_000, cache_write: 12_000, cost: 0.226, cache_hit_rate_session: 68.7, cache_hit_rate_latest: 92.4 },
      branch: "fix/navigation", extensions: [],
    } } } : undefined}
    connectionState={online ? "online" : "offline"} settingsRoute={route} onOpenSettings={openSettings} onSettingsBack={closeSettings}
    toast={null} overlays={null} renderSettings={() => null} closeBackgroundOverlay={close => close()}>
    <TimelineWorkspace timeline={files ? <ReaderFiles mode={files}>{timeline}</ReaderFiles> : timeline} footer={footer} />
  </PwaWorkspaceLayout>;
}
