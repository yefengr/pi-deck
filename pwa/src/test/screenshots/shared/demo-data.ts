import type { ProjectSummary, SlotSummary } from "@pi-deck/protocol/control";
import { PUBLISHED_FILE_TYPE, type PublishedFileDescriptor, type SequencedTimelineEvent, type ToolDetailsContent } from "@pi-deck/protocol/session";

export const DEMO_BASE_MS = Date.UTC(2026, 11, 4, 0, 30);
export const DEMO_RELAY_URL = "http://127.0.0.1:8787";
export const DEMO_SAVED_RELAY_URL = "http://127.0.0.1:8788";
export const DEMO_DEVICE_ID = "BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU=";
export const DEMO_COMPUTER = "工作电脑";
export const DEMO_CONTROL_ID = "11111111-1111-4111-8111-111111111111";
export const DEMO_TITLE = "检查工作区阅读体验";
export const DEMO_ENDPOINT = {
  endpoint_id: "22222222-2222-4222-8222-222222222222",
  runtime_instance_id: "33333333-3333-4333-8333-333333333333",
  metadata: { name: DEMO_TITLE, working: false },
};
export const DEMO_SESSION_ID = "66666666-6666-4666-8666-666666666666";
export const DEMO_LEAF_ID = "leaf-demo";
export const DEMO_SENDER = "demo-sender";
export const DEMO_PROJECT: ProjectSummary = { project_id: "88888888-8888-4888-8888-888888888888", name: DEMO_TITLE };
export const DEMO_SLOT: SlotSummary = {
  slot_id: DEMO_ENDPOINT.endpoint_id, project_id: DEMO_PROJECT.project_id, session_id: DEMO_SESSION_ID,
  runtime_instance_id: DEMO_ENDPOINT.runtime_instance_id, state: "ready",
};

export const DEMO_GROUP = "workspace-review";
export const DEMO_TOOL_PATH = "src/workspace/navigation.ts";
export const DEMO_TOOL_MARKER = "按需读取成功：工作区导航保留最近会话。";
export const DEMO_TOOL: ToolDetailsContent = {
  tool_ref: { call_entry_id: "review-navigation-entry", tool_call_id: "review-navigation" },
  tool: "read", source: "session", status: "complete", args: { path: DEMO_TOOL_PATH }, limited: false,
  result: { content: [{ type: "text", text: `${DEMO_TOOL_MARKER}

export const workspaceNavigation = {
  desktop: "sidebar",
  mobile: "drawer",
  history: "readonly",
} as const;

export function selectRecent(ids: string[], recent?: string) {
  return recent && ids.includes(recent) ? recent : ids[0] ?? null;
}` }] },
};

export const DEMO_IMAGE_NAME = "工作区布局.png";
export const DEMO_PUBLICATION_ID = "workspace-layout";
export const DEMO_IMAGE_PREVIEW = { kind: "image", width: 800, height: 500 } as const;
export const DEMO_HEAD_SEQ = 5;

/** 生成合法 PNG，不读任何文件；字节只由内存 Relay 持有，时间线只有描述。 */
export async function createDemoImage(): Promise<{ descriptor: PublishedFileDescriptor; bytes: Uint8Array<ArrayBuffer> }> {
  const canvas = document.createElement("canvas");
  canvas.width = DEMO_IMAGE_PREVIEW.width;
  canvas.height = DEMO_IMAGE_PREVIEW.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Recording requires a 2D canvas to generate its demo PNG");
  const rect = (color: string, x: number, y: number, w: number, h: number) => {
    ctx.fillStyle = color;
    ctx.fillRect(x, y, w, h);
  };
  rect("#e8eefc", 0, 0, canvas.width, canvas.height);
  rect("#233555", 34, 36, 732, 60);
  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 25px system-ui";
  ctx.fillText("PI DECK / WORKSPACE LAYOUT", 58, 75);
  rect("#ccd9f4", 34, 112, 214, 352);
  rect("#ffffff", 264, 112, 502, 352);
  for (let i = 0; i < 5; i++) rect(i === 0 ? "#5979ba" : "#a9bcdf", 54, 140 + i * 44, 174, 24);
  rect("#5979ba", 290, 138, 142, 21);
  rect("#e1e9fb", 290, 184, 450, 104);
  rect("#edf2fa", 290, 304, 450, 78);
  rect("#ccd9f4", 290, 410, 450, 26);
  const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(
    (result) => result ? resolve(result) : reject(new Error("Could not encode the recording demo PNG")), "image/png",
  ));
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return {
    bytes,
    descriptor: { publication_id: DEMO_PUBLICATION_ID, file_name: DEMO_IMAGE_NAME, mime_type: "image/png", byte_length: bytes.length, tool_call_id: "publish-layout" },
  };
}

export function demoTimeline(descriptor: PublishedFileDescriptor): SequencedTimelineEvent[] {
  const { publication_id, ...data } = descriptor;
  const common = (event_id: string, event_seq: number, group_id = DEMO_GROUP) => ({
    event_id, event_seq, group_id, timestamp: DEMO_BASE_MS + event_seq * 1_000, session_id: DEMO_SESSION_ID, leaf_id: DEMO_LEAF_ID,
  });
  return [
    { ...common("review-question", 1, "review-user"), kind: "user", message_id: "review-question", origin: "pwa", sender_ref: DEMO_SENDER, delivery: "normal", status: "committed",
      blocks: [{ type: "text", text: "帮我核对工作区的会话导航，附一张桌面布局图。" }] },
    { ...common("review-tool", 2), kind: "tool", tool_call_id: DEMO_TOOL.tool_ref.tool_call_id, tool: DEMO_TOOL.tool, representation: "summary", tool_ref: DEMO_TOOL.tool_ref, summary: { action: "read", path: DEMO_TOOL_PATH }, status: "complete" },
    { ...common("review-answer", 3), kind: "assistant", status: "complete", blocks: [{ type: "text", text: "工作区导航已核对。桌面侧栏和移动抽屉会保留最近打开的会话，历史会话继续保持只读。\n\n布局图展示了导航、对话与输入区的分布。" }] },
    { ...common(publication_id, 4), kind: "custom", truncated: false, payload: { custom_type: PUBLISHED_FILE_TYPE, data } },
    { ...common("review-complete", DEMO_HEAD_SEQ), kind: "run_end", status: "complete" },
  ];
}
