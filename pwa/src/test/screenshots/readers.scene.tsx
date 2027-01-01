import { expect } from "vitest";
import { page, userEvent } from "vitest/browser";
import { FILE_PREVIEW_MAX_BYTES } from "@pi-air/protocol/session";
import { readerDocument, sentAttachmentItems } from "./shared/reader-assets";
import { summaryTools } from "./shared/reader-tools";
import { getMessages } from "@/lib/i18n";
import {
  ReaderWorkspace, assistantText, navigationDiff, publicationEvent, publishedCode, publishedError,
  publishedImage, publishedMarkdown, publishedNotes, publishedWaiting, readerEventBase, referenceArchiveName,
  thoughtItems, timelineItem, toolResult, verificationGuide, verificationLog, verificationSource, type ReaderSceneOptions,
} from "./readers-fixtures";
import { captureScene, prepareScene, renderScene, sceneTest, type SceneLayout } from "./scenes";

const TOOL_BODY = ".pwa-tool-reader-scroll";
const FILE_BODY = ".pwa-file-reader-scroll";
const PROCESS_GROUP = ".pwa-process-group";

async function click(selector: string, index = 0) {
  const target = () => document.querySelectorAll<HTMLButtonElement>(selector).item(index);
  await expect.poll(target).not.toBeNull();
  await userEvent.click(target());
}

/** 可见性必须落在实际视口内，而非仅存在于折叠区域或滚动内容的屏外。 */
async function visible(selector: string, text?: string) {
  await expect.poll(() => [...document.querySelectorAll<HTMLElement>(selector)].some(element => {
    if (text !== undefined && !element.textContent?.includes(text)) return false;
    if (!element.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
    const rect = element.getBoundingClientRect();
    const scroll = element.closest('.pwa-tool-reader-scroll, .pwa-file-reader-scroll, .pwa-message-list');
    const scroller = scroll?.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.left < innerWidth
      && rect.bottom > Math.max(0, scroller?.top ?? 0) && rect.top < Math.min(innerHeight, scroller?.bottom ?? innerHeight);
  })).toBe(true);
}

async function reader(layout: SceneLayout, name: string) {
  const dialog = page.getByRole(layout === "desktop" ? "region" : "dialog", { name, exact: true });
  await expect.element(dialog).toBeVisible();
  await expect.poll(() => {
    const element = dialog.element();
    if (element.hasAttribute("data-pwa-moving") || getComputedStyle(element).opacity !== "1") return null;
    const rect = element.getBoundingClientRect();
    return [Math.round(rect.right), Math.round(rect.width), Math.round(rect.height)];
  }).toEqual(layout === "desktop" ? [1440, 680, 900] : [390, 390, 844]);
}

async function expandGroups() {
  for (const group of document.querySelectorAll<HTMLButtonElement>(`${PROCESS_GROUP} button.pwa-process-head[aria-expanded="false"]`)) {
    await userEvent.click(group);
    await expect.element(page.elementLocator(group)).toHaveAttribute("aria-expanded", "true");
  }
}

async function openTool(index = 0) {
  await expandGroups();
  await click(".pwa-tool-card .pwa-tool-action", index);
}

async function openFile(id: string, image = false) {
  const selector = `[data-publication-id="${id}"]`;
  if (image) {
    const thumbnail = `${selector} button.pwa-published-image`;
    await expect.poll(() => document.querySelector<HTMLImageElement>(`${thumbnail} img`)?.naturalWidth ?? 0).toBeGreaterThan(0);
    await click(thumbnail);
  } else {
    await visible(`${selector} button.pwa-published-row`);
    const action = page.elementLocator(document.querySelector(selector)!).getByRole("button", { name: getMessages().files.view, exact: true });
    await action.click();
  }
}

const fileItems = (file: Parameters<typeof publicationEvent>[0], text: string) => [assistantText(text), timelineItem(publicationEvent(file))];
const toolPath = "pwa/src/components/pwa/tool-card.tsx";
const editPatch = `--- a/${toolPath}\n+++ b/${toolPath}\n@@ -18,2 +18,3 @@\n-// 只有修改用文件外形\n+// 只有修改用文件外形，内含 ± 与增删行数呼应\n+// 读取用眼睛、写入用铅笔\n const TOOL_TYPE_ICONS = {};`;
const mixedTools = [
  assistantText("五类工具各一次，展开过程组查看类型图标。"),
  toolResult("read", { path: toolPath, offset: 53, limit: 40 }, "export function ToolCard() {\n  return <button>Read file</button>;\n}\n"),
  toolResult("bash", { command: "pnpm typecheck" }, "仅本页演示：命令没有实际执行。\n" + "检查模块与类型…\n".repeat(80) + "类型检查完成。"),
  toolResult("grep", { pattern: "TOOL_TYPE_ICONS", path: "pwa/src" }, `${toolPath}:16: export const TOOL_TYPE_ICONS = {\npwa/src/components/pwa/tool-reader.tsx:7: import { TOOL_TYPE_ICONS } from "./tool-card";`),
  toolResult("edit", { path: toolPath }, `Successfully replaced 1 block(s) in ${toolPath}.`, { patch: editPatch }),
  toolResult("write", { path: "docs/notes.md", content: readerDocument }, "Successfully wrote to docs/notes.md"),
  timelineItem({ ...readerEventBase, event_id: "types-run-end", kind: "run_end", status: "complete" }),
].map(item => {
  // 保留这组截图原有的 08:00 完成时间（Asia/Shanghai）。
  if (item.kind !== "event") return item;
  return timelineItem({ ...item.event, timestamp: item.event.kind === "run_end" ? 1000 : 1 });
});
const summaries = [
  timelineItem({ ...readerEventBase, event_id: "compact", kind: "compaction", truncated: false, payload: { summary: "## 上下文摘要\n\n保留当前目标、草稿与阅读上下文。" } }),
  timelineItem({ ...readerEventBase, event_id: "branch", kind: "branch_summary", truncated: false, payload: { summary: "## 分支摘要\n\n此分支使用内存中的演示数据。" } }),
  timelineItem({ ...readerEventBase, event_id: "provider", kind: "provider_error", description: "503: Service Unavailable", provider: "pm", model: "example-model", retry_count: 2 }),
];
const documentItems = [assistantText("我把导航的检查步骤、运行命令和回归观察整理成了文档。"),
  toolResult("write", { path: "docs/navigation-checklist.md", content: verificationGuide }, "Successfully wrote to docs/navigation-checklist.md")];

function scene(layout: SceneLayout, name: string, options: ReaderSceneOptions, inspect: () => Promise<void>, capture: () => Promise<void>) {
  sceneTest(layout, `${layout}-${name}`, async () => {
    await prepareScene(layout);
    const screen = await renderScene(<ReaderWorkspace {...options} />);
    try {
      await visible(".pwa-message-list");
      if (layout === "desktop") {
        const { chat, navigation } = getMessages();
        const sidebar = screen.getByRole("complementary", { name: navigation.workspaceNavigation, exact: true });
        await expect.element(sidebar.getByRole("region", { name: chat.sessions, exact: true })).toBeVisible();
        const offline = options.files === "offline";
        const title = offline ? "已保存的界面检查" : "工作区导航验收";
        await expect.element(sidebar.getByRole("button", { name: title, exact: true })).toHaveAttribute("aria-current", "true");
        await expect.element(screen.getByRole("heading", { level: 1, name: title, exact: true })).toBeVisible();
        await visible(".pwa-title-bar-heading .pwa-title-bar-project", offline ? "工作电脑" : "工作电脑 · pi-air");
      }
      await inspect();
      await capture();
    } finally {
      await screen.unmount();
    }
  });
}

scene("desktop", "tool-summary-expanded", { items: mixedTools }, async () => {
  await expandGroups();
  await visible(".pwa-process-head[aria-expanded='true']");
  for (const type of ["eye", "terminal", "search", "file-diff", "pencil"]) await visible(`.pwa-tool-card svg.lucide-${type}`);
  await visible(".pwa-tool-card .pwa-tool-diff", "+2−1");
}, () => captureScene("desktop-tool-summary-expanded"));

scene("desktop", "tool-demand-details", { items: summaryTools, running: true }, async () => {
  await openTool();
  await reader("desktop", `${getMessages().tools.actionRead} pwa/src/components/pwa/tool-reader.tsx`);
  await visible(`${TOOL_BODY} .pwa-reader-source-text`, "按需返回的完整读取结果");
}, () => captureScene("desktop-tool-demand-details"));

scene("mobile", "tool-details-loading", { items: summaryTools, running: true, detailsReply: "loading" }, async () => {
  await openTool(1);
  await reader("mobile", `${getMessages().tools.actionCommand} pnpm typecheck`);
  await visible(`${TOOL_BODY} .pwa-tool-notice`, getMessages().tools.detailsLoading);
}, () => captureScene("mobile-tool-details-loading"));

scene("mobile", "tool-details-error", { items: summaryTools, running: true, detailsReply: "error" }, async () => {
  await openTool(1);
  await reader("mobile", `${getMessages().tools.actionCommand} pnpm typecheck`);
  await visible(`${TOOL_BODY} .pwa-tool-notice`, getMessages().tools.detailsUnavailable);
  await expect.element(page.getByRole("button", { name: getMessages().common.retry, exact: true })).toBeVisible();
}, () => captureScene("mobile-tool-details-error"));

scene("mobile", "tool-details-live-preview", { items: summaryTools, running: true }, async () => {
  await openTool(2);
  await reader("mobile", `${getMessages().tools.actionCommand} pnpm test`);
  await visible(`${TOOL_BODY} .pwa-tool-notice`, getMessages().tools.detailsPreview);
  await visible(`${TOOL_BODY} .pwa-reader-log`, "运行中的输出预览");
}, () => captureScene("mobile-tool-details-live-preview"));

const runCommand = "pnpm --filter pwa test:component:workspace";
scene("desktop", "tool-command-and-output", { items: [assistantText("接下来跑定向验证，检查项目切换、导航焦点和只读历史。"),
  toolResult("bash", { command: runCommand }, verificationLog)] }, async () => {
  await openTool();
  await reader("desktop", `${getMessages().tools.actionCommand} ${runCommand}`);
  await visible(`${TOOL_BODY} .pwa-reader-command`, runCommand);
  await visible(`${TOOL_BODY} .pwa-reader-log`, "离线历史不触发会话重启");
}, () => captureScene("desktop-tool-command-and-output"));

scene("mobile", "tool-search-and-results", { items: mixedTools }, async () => {
  await openTool(2);
  await reader("mobile", `${getMessages().tools.actionSearch} TOOL_TYPE_ICONS`);
  await visible(".pwa-reader-search", "TOOL_TYPE_ICONS");
  await visible(".pwa-reader-search", "pwa/src");
  await visible(".pwa-reader-block", "tool-card.tsx:16");
}, () => captureScene("mobile-tool-search-and-results"));

const diffItems = [assistantText("项目恢复逻辑已调整，离线历史继续保留只读入口。"),
  toolResult("edit", { path: "src/workspace/navigation.ts" }, "Successfully replaced 1 block(s) in src/workspace/navigation.ts.", { patch: navigationDiff })];
async function inspectDiff(layout: SceneLayout) {
  await openTool();
  await reader(layout, `${getMessages().tools.actionEdit} src/workspace/navigation.ts`);
  await visible(`${TOOL_BODY} .pwa-reader-diff-row.pwa-reader-diff-add`, "离线历史保持只读");
  await visible(`${TOOL_BODY} .pwa-reader-diff-row.pwa-reader-diff-remove`, '"hidden"');
}
scene("desktop", "tool-diff-reader", { items: diffItems }, () => inspectDiff("desktop"), () => captureScene("desktop-tool-diff-reader"));
scene("mobile", "tool-diff-reader", { items: diffItems }, () => inspectDiff("mobile"), () => captureScene("mobile-tool-diff-reader"));

scene("mobile", "thinking-reader", { items: thoughtItems }, async () => {
  await expandGroups();
  await click(".pwa-thinking-process-row-action");
  await reader("mobile", getMessages().timeline.thinkingTrace);
  await visible(".pwa-thinking-reader-scroll strong", "先梳理导航状态");
  await visible(".pwa-thinking-reader-scroll p", "不自动启动 Pi");
}, () => captureScene("mobile-thinking-reader"));

const compactionTimeline = [
  assistantText("我先核对桌面侧栏和手机抽屉的导航逻辑。", "before"),
  toolResult("read", { path: "src/workspace/navigation.ts" }, verificationSource),
  timelineItem({ ...readerEventBase, event_id: "compact", kind: "compaction", truncated: false, payload: { summary: "核对会话切换时的阅读位置。" } }),
  assistantText("两个入口使用同一份会话列表。接下来检查切换项目后，能否回到上次阅读的位置。", "after"),
  timelineItem({ ...readerEventBase, event_id: "end", kind: "run_end", status: "complete" }),
];
async function checkDivider() {
  await visible(".pwa-process-status-complete");
  await visible(".pwa-summary-entry[data-compaction] button", getMessages().summaryReader.compactionComplete);
}
scene("desktop", "compaction-divider", { items: compactionTimeline }, checkDivider, () => captureScene("desktop-compaction-divider"));
scene("mobile", "compaction-divider", { items: compactionTimeline }, checkDivider, () => captureScene("mobile-compaction-divider"));

for (const layout of ["desktop", "mobile"] as const) {
  scene(layout, "model-error-reader", { items: summaries }, async () => {
    await click(".provider_error button");
    await reader(layout, getMessages().summaryReader.providerError);
    await visible(".pwa-summary-error-text", "503: Service Unavailable");
    await visible(".pwa-summary-error-text", getMessages().summaryReader.errorRetryCount(2));
  }, () => layout === "desktop" ? captureScene("desktop-model-error-reader") : captureScene("mobile-model-error-reader"));
}

scene("desktop", "compaction-summary", { items: summaries }, async () => {
  await click(".pwa-summary-action");
  await reader("desktop", getMessages().summaryReader.compaction);
  await visible(".pwa-summary-reader-scroll p", "保留当前目标、草稿与阅读上下文");
}, () => captureScene("desktop-compaction-summary"));

scene("mobile", "branch-summary", { items: summaries }, async () => {
  await click(".pwa-summary-action", 1);
  await reader("mobile", getMessages().summaryReader.branchSummary);
  await visible(".pwa-summary-reader-scroll p", "此分支使用内存中的演示数据");
}, () => captureScene("mobile-branch-summary"));

async function openGuide(layout: SceneLayout) {
  await openTool();
  await reader(layout, `${getMessages().tools.actionWrite} docs/navigation-checklist.md`);
  await visible(`${TOOL_BODY} .pwa-file-markdown h1`, "工作区导航验收指南");
  const toggle = page.getByRole("button", { name: getMessages().files.contents, exact: true });
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  expect(document.querySelector(".pwa-reader-toc")).toBeNull();
  return toggle;
}

scene("desktop", "document-markdown", { items: documentItems }, async () => {
  await openGuide("desktop");
  await visible(".pwa-session-status-trigger");
  await expect.element(page.getByRole("button", { name: getMessages().sessionStatus.title, exact: true }))
    .toHaveAttribute("aria-description", `${getMessages().sessionStatus.occupied} 42.0%`);
  await visible(`${TOOL_BODY} .pwa-file-markdown table`, "保留滚动位置");
  await visible(`${TOOL_BODY} .pwa-code-block code`, "test:component:workspace");
}, () => captureScene("desktop-document-markdown"));

scene("desktop", "document-status", { items: documentItems }, async () => {
  await openGuide("desktop");
  await click(".pwa-session-status-trigger");
  await visible(".pwa-session-status-drawer", getMessages().sessionStatus.title);
  await visible(".pwa-reader-dock .pwa-file-markdown h1", "工作区导航验收指南");
}, () => captureScene("desktop-document-status"));

async function inspectContents(mode: "popover" | "side") {
  const contents = page.getByRole("navigation", { name: getMessages().files.contents, exact: true });
  await expect.element(contents).toHaveAttribute("data-layout", mode);
  await expect.element(contents.getByRole("button", { name: "核对滚动位置", exact: true })).toBeVisible();
  await expect.poll(() => getComputedStyle(contents.element()).opacity).toBe("1");
  await visible(".pwa-reader-toc [aria-current='location']", "工作区导航验收指南");
}

for (const layout of ["desktop", "mobile"] as const) {
  scene(layout, "document-contents", { items: documentItems }, async () => {
    const toggle = await openGuide(layout);
    await toggle.click();
    await inspectContents("popover");
  }, () => layout === "desktop" ? captureScene("desktop-document-contents") : captureScene("mobile-document-contents"));
}

scene("desktop", "document-contents-side", { items: documentItems }, async () => {
  await openGuide("desktop");
  const separator = page.getByRole("separator", { name: getMessages().navigation.resizeReader, exact: true }).element();
  separator.focus();
  await userEvent.keyboard("{End}");
  separator.blur();
  await expect.poll(() => document.querySelector(".pwa-tool-reader-body")!.getBoundingClientRect().width).toBeGreaterThanOrEqual(760);
  await inspectContents("side");
}, () => captureScene("desktop-document-contents-side"));

const links = [assistantText("已整理好工作区导航的验收材料。你可以先看 [验收指南](docs/checklist.md)，再对照 [导航源码](src/navigation.ts)。\n\n运行 `pnpm test` 可复查项目排序。")];
const LINK_READER = ".pwa-file-reader";
const loadingTitle = "最新验收指南";
const errorTitle = "旧版验收记录";
const referenceOptions = (text: string, id: string): ReaderSceneOptions => ({ items: [assistantText(text, id)], files: "references" });
const loadingLink = referenceOptions(`可以打开 [${loadingTitle}](docs/checklist.md) 核对桌面与手机上的导航路径。`, "loading");
const errorLink = referenceOptions(`可用 [${errorTitle}](docs/old.md) 对照上次的检查结果。`, "missing");
const archiveLink = referenceOptions("我把验收记录打包了，原件见 [验收材料压缩包](docs/evidence.zip)。", "archive");

async function openLinkReader(layout: SceneLayout, title: string) {
  await click(".pwa-file-reference");
  await reader(layout, title);
  await expect.poll(() => document.querySelectorAll(LINK_READER).length).toBe(1);
  return page.elementLocator(document.querySelector(LINK_READER)!);
}

async function inspectLinkLoading(layout: SceneLayout) {
  await openLinkReader(layout, loadingTitle);
  await visible(`${LINK_READER} [role="status"]`, getMessages().files.fetching);
}

async function inspectLinkError(layout: SceneLayout) {
  const drawer = await openLinkReader(layout, errorTitle);
  await visible(`${LINK_READER} [role="alert"]`, getMessages().files.unavailable);
  await expect.element(drawer.getByRole("button", { name: getMessages().common.retry, exact: true })).toBeEnabled();
}

async function inspectArchiveLink(layout: SceneLayout, save = false) {
  const { files } = getMessages();
  const drawer = await openLinkReader(layout, referenceArchiveName);
  await visible(`${LINK_READER} [role="status"]`, files.noPreview);
  const download = drawer.getByRole("button", { name: files.downloadOriginal, exact: true });
  await expect.element(download).toBeEnabled();
  if (!save) return;
  await download.click();
  const saveLink = drawer.getByRole("link", { name: files.save, exact: true });
  await expect.element(saveLink).toBeVisible();
  await expect.element(saveLink).toHaveAttribute("href", expect.stringMatching(/^blob:/));
  await expect.element(saveLink).toHaveAttribute("download", referenceArchiveName);
  await expect.element(drawer.getByRole("status").filter({ hasText: files.downloadSaveReady })).toBeVisible();
}
scene("desktop", "file-links", { items: links, files: "ready" }, async () => {
  await visible(".pwa-file-reference", "导航源码");
}, () => captureScene("desktop-file-links"));
scene("mobile", "file-links", { items: links, files: "ready" }, async () => {
  await visible(".pwa-file-reference", "验收指南");
}, () => captureScene("mobile-file-links"));
scene("desktop", "file-link-states", loadingLink, () => inspectLinkLoading("desktop"), () => captureScene("desktop-file-link-states"));
scene("mobile", "file-link-states", loadingLink, () => inspectLinkLoading("mobile"), () => captureScene("mobile-file-link-states"));
scene("desktop", "file-link-error", errorLink, () => inspectLinkError("desktop"), () => captureScene("desktop-file-link-error"));
scene("mobile", "file-link-error", errorLink, () => inspectLinkError("mobile"), () => captureScene("mobile-file-link-error"));
scene("desktop", "file-link-download", archiveLink, () => inspectArchiveLink("desktop"), () => captureScene("desktop-file-link-download"));
scene("mobile", "file-link-download", archiveLink, () => inspectArchiveLink("mobile"), () => captureScene("mobile-file-link-download"));
scene("desktop", "file-link-save", archiveLink, () => inspectArchiveLink("desktop", true), () => captureScene("desktop-file-link-save"));
scene("mobile", "file-link-save", archiveLink, () => inspectArchiveLink("mobile", true), () => captureScene("mobile-file-link-save"));

const deliveryArchive = { ...publishedNotes, publication_id: "archive", file_name: "验收材料.zip", byte_length: 3_145_728, mime_type: "application/zip" };
const delivery: ReaderSceneOptions = { files: "ready", items: [
  timelineItem(publicationEvent(publishedImage)),
  timelineItem(publicationEvent(publishedMarkdown)),
  timelineItem(publicationEvent({ ...deliveryArchive, publication_id: "word", file_name: "工作区导航布局与交互验收说明（桌面与手机）.docx", mime_type: "application/zip", byte_length: 86_016 })),
  timelineItem(publicationEvent(deliveryArchive)),
  assistantText("材料已整理好，另见[导航源码](src/navigation.ts)和[参考图](docs/layout.png)。"),
  timelineItem({ ...readerEventBase, event_id: "end", kind: "run_end", status: "complete" }),
] };
async function inspectDelivery() {
  await expect.poll(() => document.querySelector<HTMLImageElement>(".pwa-published-image img")?.naturalWidth).toBeGreaterThan(0);
  const list = document.querySelector<HTMLElement>(".pwa-message-list")!;
  // 将引用行放在标题栏下方，同时展示末尾完成时间，避免默认贴底裁去正文。
  const reply = list.querySelector<HTMLElement>(".pwa-message.assistant")!;
  list.scrollTop += reply.getBoundingClientRect().top - list.getBoundingClientRect().top - 8;
  await visible(".pwa-message-list .pwa-file-reference");
  await visible(".pwa-published-file + .pwa-turn-meta");
  expect(document.querySelectorAll(".pwa-published-file")).toHaveLength(4);
  expect(document.querySelector(`[data-publication-id="${publishedImage.publication_id}"] .lucide-eye`)).toBeNull();
  expect(document.querySelectorAll(".pwa-published-file .lucide-eye")).toHaveLength(1);
  expect(document.querySelectorAll(".pwa-published-file .lucide-download")).toHaveLength(4);
}
scene("desktop", "delivery", delivery, inspectDelivery, () => captureScene("desktop-delivery"));
scene("mobile", "delivery", delivery, inspectDelivery, () => captureScene("mobile-delivery"));

const downloads: ReaderSceneOptions = { files: "states", items: [
  assistantText("归档包和原始设计图可以分别下载。"),
  timelineItem(publicationEvent({ ...deliveryArchive, publication_id: "missing-archive", file_name: "旧版材料.zip" })),
  timelineItem(publicationEvent(deliveryArchive)),
  timelineItem(publicationEvent({ ...publishedImage, publication_id: "large", file_name: "导航设计原图.png", byte_length: 14 * 1024 * 1024 })),
] };
async function inspectDownloads() {
  await click('[data-publication-id="missing-archive"] button');
  await visible('[data-publication-id="missing-archive"] .pwa-published-error');
  await click('[data-publication-id="archive"] button');
  const { common, files } = getMessages();
  await visible('[data-publication-id="archive"] .pwa-published-progress', files.downloadProgress("50", "1,572,864", "3,145,728"));
  const archive = page.getByRole("article", { name: deliveryArchive.file_name, exact: true });
  await expect.element(archive.getByRole("button", { name: common.cancel, exact: true })).toBeEnabled();
  await expect.element(archive.getByRole("link", { name: files.save, exact: true })).not.toBeInTheDocument();
  await visible('[data-publication-id="large"]', files.largeImage);
}
scene("desktop", "delivery-downloads", downloads, inspectDownloads, () => captureScene("desktop-delivery-downloads"));
scene("mobile", "delivery-downloads", downloads, inspectDownloads, () => captureScene("mobile-delivery-downloads"));

const largeText = { ...publishedNotes, publication_id: "large-text", file_name: "完整验收日志.txt", byte_length: FILE_PREVIEW_MAX_BYTES + 1 };
for (const layout of ["desktop", "mobile"] as const) {
  for (const stage of ["reconnecting", "verifying"] as const) {
    scene(layout, `file-transfer-${stage}`, { files: "states", downloadStage: stage, items: [
      assistantText("这份完整验收日志超过预览上限，可以下载原件。"), timelineItem(publicationEvent(largeText)),
    ] }, async () => {
      const { common, files } = getMessages();
      const card = page.getByRole("article", { name: largeText.file_name, exact: true });
      await expect.element(card.getByRole("button", { name: files.view, exact: true })).not.toBeInTheDocument();
      await card.getByRole("button", { name: files.download, exact: true }).click();
      const status = stage === "reconnecting" ? files.downloadReconnecting : files.downloadVerifying;
      await visible('[data-publication-id="large-text"] .pwa-published-progress', status);
      await expect.element(card.getByRole("button", { name: common.cancel, exact: true })).toBeEnabled();
      await expect.element(card.getByRole("link")).not.toBeInTheDocument();
    }, async () => {
      if (stage === "reconnecting") {
        if (layout === "mobile") await captureScene("mobile-file-transfer-reconnecting");
        else await captureScene("desktop-file-transfer-reconnecting");
      } else if (layout === "mobile") await captureScene("mobile-file-transfer-verifying");
      else await captureScene("desktop-file-transfer-verifying");
      const { common, files } = getMessages();
      const card = page.getByRole("article", { name: largeText.file_name, exact: true });
      await card.getByRole("button", { name: common.cancel, exact: true }).click();
      await expect.element(card.getByRole("button", { name: files.download, exact: true })).toBeEnabled();
    });
  }
}
scene("mobile", "reference-wait", referenceOptions("我把要点写在了[最新验收指南](docs/checklist.md)里。", "metadata"), async () => {
  await click(".pwa-file-reference");
  await visible(".pwa-reference-wait button", getMessages().common.cancel);
}, () => captureScene("mobile-reference-wait"));
scene("mobile", "reference-image", referenceOptions("请查看[导航布局图](docs/layout.png)。", "image-loading"), async () => {
  await openLinkReader("mobile", "导航布局图");
  await visible('.pwa-file-reader[data-image-reader] [role="status"]', getMessages().files.fetching);
}, () => captureScene("mobile-reference-image"));

scene("mobile", "published-markdown", { items: fileItems(publishedMarkdown, "示例已经发布，可以直接打开对照 Markdown 排版。"), files: "ready" }, async () => {
  await openFile(publishedMarkdown.publication_id);
  await reader("mobile", publishedMarkdown.file_name);
  await visible(`${FILE_BODY} .pwa-file-markdown h1`, "阅读与对话并排");
  await visible(`${FILE_BODY} .pwa-code-block code`, "const panel");
}, () => captureScene("mobile-published-markdown"));

scene("desktop", "published-code", { items: fileItems(publishedCode, "导航状态选择函数已发布，可直接核对源码。"), files: "ready" }, async () => {
  await openFile(publishedCode.publication_id);
  await reader("desktop", publishedCode.file_name);
  await visible(`${FILE_BODY} .pwa-file-plain`, "export function selectProject");
  await visible(`${FILE_BODY} .pwa-reader-file-info`, getMessages().files.plainText);
}, () => captureScene("desktop-published-code"));

scene("mobile", "published-plain-text", { items: fileItems(publishedNotes, "这是本轮验收记录的纯文本版本。"), files: "ready" }, async () => {
  await openFile(publishedNotes.publication_id);
  await reader("mobile", publishedNotes.file_name);
  await visible(`${FILE_BODY} .pwa-file-plain`, "返回会话：保持原阅读位置");
}, () => captureScene("mobile-published-plain-text"));

scene("desktop", "image-lightbox", { items: fileItems(publishedImage, "打开布局草图可查看大图。"), files: "ready" }, async () => {
  await openFile(publishedImage.publication_id, true);
  await reader("desktop", publishedImage.file_name);
  await page.getByRole("button", { name: getMessages().files.fullscreen, exact: true }).click();
  const overlay = page.getByRole("dialog", { name: publishedImage.file_name, exact: true });
  await expect.element(overlay.getByRole("button", { name: getMessages().files.closeFullscreen })).toBeVisible();
  await expect.poll(() => overlay.element().querySelector("img")?.naturalWidth).toBe(640);
  await expect.poll(() => overlay.element().hasAttribute("data-pwa-moving")).toBe(false);
}, () => captureScene("desktop-image-lightbox"));

scene("mobile", "published-image", { items: fileItems(publishedImage, "打开布局草图可查看大图。"), files: "ready" }, async () => {
  await openFile(publishedImage.publication_id, true);
  await reader("mobile", publishedImage.file_name);
  await expect.poll(() => document.querySelector<HTMLImageElement>(".pwa-file-image-stage img")?.naturalWidth ?? 0).toBe(640);
  await visible(".pwa-file-image-stage img");
  await visible(".pwa-file-zoom", "100%");
}, () => captureScene("mobile-published-image"));

scene("mobile", "published-fetch-states", { items: fileItems(publishedWaiting, "打开文件查看进度。"), files: "states" }, async () => {
  await openFile(publishedWaiting.publication_id);
  await visible('.pwa-file-feedback[role="status"]', "50%");
}, () => captureScene("mobile-published-fetch-states"));
scene("desktop", "published-error", { items: fileItems(publishedError, "打开文件查看内容。"), files: "states" }, async () => {
  await openFile(publishedError.publication_id);
  await visible('.pwa-file-feedback [role="alert"]', getMessages().files.unavailable);
}, () => captureScene("desktop-published-error"));

scene("desktop", "published-offline-original", { items: fileItems(publishedMarkdown, "历史里保存了已发布文件的名称与大小。"), files: "offline" }, async () => {
  await visible(".pwa-published-file", publishedMarkdown.file_name);
  await visible(".pwa-published-file", getMessages().files.offline);
  expect(document.querySelector(".pwa-published-file button, .pwa-published-file a")).toBeNull();
}, () => captureScene("desktop-published-offline-original"));

scene("desktop", "sent-image-original", { items: sentAttachmentItems, files: "ready" }, async () => {
  const name = "界面截图.png";
  await page.getByRole("button", { name: getMessages().attachments.view(name), exact: true }).click();
  await reader("desktop", name);
  await expect.poll(() => document.querySelector<HTMLImageElement>(".pwa-file-image-stage img")?.naturalWidth ?? 0).toBe(640);
  await visible(".pwa-file-image-stage img");
  await visible(".pwa-file-zoom", "100%");
}, () => captureScene("desktop-sent-image-original"));

scene("mobile", "sent-attachment-cards", { items: sentAttachmentItems, files: "ready" }, async () => {
  await visible('.pwa-attachment-card[data-attachment-id="sent-photo"]', "界面截图.png");
  await expect.poll(() => document.querySelector<HTMLImageElement>('img.pwa-attachment-thumb[alt="界面截图.png"]')?.naturalWidth ?? 0).toBe(96);
  await visible('.pwa-attachment-card[data-attachment-id="sent-notes"]', "调整说明.md");
  for (const file of ["界面截图.png", "调整说明.md"]) {
    await expect.element(page.getByRole("button", { name: getMessages().attachments.view(file), exact: true })).toBeEnabled();
  }
}, () => captureScene("mobile-sent-attachment-cards"));
