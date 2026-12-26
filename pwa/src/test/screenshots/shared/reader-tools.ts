import { useEffect, useMemo } from "react";
import type { ClientFrame, ToolDetailsContent } from "@pi-deck/protocol/session";
import type { ToolDetailsView } from "@/components/pwa/tool-details-context";
import { encodeBase64 } from "@/lib/pi-deck/encoding";
import type { TimelineViewItem } from "@/lib/pwa/timeline-runtime";
import { ToolDetailsController } from "@/lib/pwa/tool-details";

const base = { session_id: "reader-scenes", leaf_id: "leaf", group_id: "demo", timestamp: 1 };
const readPath = "pwa/src/components/pwa/tool-reader.tsx";
type DetailTool = {
  id: string;
  tool: string;
  summary: { action: "execute"; command: string } | { action: "read"; path: string };
  output: string;
  running?: boolean;
};
const tools: DetailTool[] = [
  { id: "details-read", tool: "read", summary: { action: "read", path: readPath },
    output: "仅本页演示：按需返回的完整读取结果。\n" + "export function ToolReader() { /* 演示内容 */ }\n".repeat(24) },
  { id: "details-check", tool: "bash", summary: { action: "execute", command: "pnpm typecheck" },
    output: "仅本页演示：命令没有实际执行。\n类型检查通过。" },
  { id: "details-test", tool: "bash", summary: { action: "execute", command: "pnpm test" }, running: true,
    output: "仅本页演示：运行中的输出预览。\n正式结果保存后，阅读器原位换成完整详情。" },
];

export const summaryTools: TimelineViewItem[] = [
  { kind: "event", event: { ...base, event_id: "details-intro", kind: "assistant", status: "complete", blocks: [{ type: "text", text: "工具行只带摘要；点开工具行后，阅读器才请求详情。" }] } },
  ...tools.map(({ id, tool, running, summary }): TimelineViewItem => {
    const row = { ...base, kind: "tool", tool_call_id: id, tool, representation: "summary", summary, tool_ref: { call_entry_id: `${id}-entry`, tool_call_id: id } } as const;
    return running
      ? { kind: "partial", createdAt: 2, partial: { ...row, protocol_version: 2, type: "timeline_partial", partial_id: `tool:${id}`, status: "running" } }
      : { kind: "event", event: { ...row, event_id: id, status: "complete" } };
  }),
];

export type DetailsReply = "loading" | "details" | "error";
type OpenFrame = Extract<ClientFrame, { type: "tool_details_open" }>;
async function respond(controller: ToolDetailsController, request: OpenFrame, mode: DetailsReply) {
  if (mode === "loading") return;
  const response = { protocol_version: 2, target_channel_id: request.channel_id, in_reply_to: request.id, session_id: request.session_id,
    leaf_id: request.leaf_id, group_id: request.group_id, tool_ref: request.tool_ref, revision: 1 } as const;
  const entry = tools.find(item => item.id === request.tool_ref.tool_call_id);
  if (!entry || mode === "error") {
    controller.receive({ ...response, type: "tool_details_error", code: "unavailable", terminal: true, retryable: true });
    return;
  }
  const content: ToolDetailsContent = { tool_ref: request.tool_ref, tool: entry.tool, source: entry.running ? "preview" : "session",
    status: entry.running ? "running" : "complete", args: entry.summary.action === "execute" ? { command: entry.summary.command } : { path: entry.summary.path },
    result: { content: [{ type: "text", text: entry.output }] }, limited: Boolean(entry.running) };
  const bytes = new TextEncoder().encode(JSON.stringify(content));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  controller.receive({ ...response, type: "tool_details_chunk", index: 0, data_base64: encodeBase64(bytes), final: true, total_bytes: bytes.length,
    sha256: Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("") });
}

/** 每张图只打开一次详情，不读写 IndexedDB；请求仍经过正式控制器。 */
export function useReaderToolDetails(sourceKey: string, reply: DetailsReply = "details") {
  const view = useMemo<ToolDetailsView>(() => {
    const controller = new ToolDetailsController({ get: async () => undefined, put: async () => {} });
    return { controller, sourceKey, online: true,
      scope: { ownerId: "reader-owner", deviceId: "reader-computer", endpointId: "reader-live", sessionId: base.session_id },
      connection: () => ({ channelId: "reader-channel", sessionId: base.session_id, leafId: base.leaf_id, generation: "reader-control",
        send: async frame => {
          if (frame.type === "tool_details_open") queueMicrotask(() => { void respond(controller, frame, reply); });
        },
      }),
    };
  }, [sourceKey, reply]);
  useEffect(() => () => view.controller.cancel(), [view]);
  return view;
}
