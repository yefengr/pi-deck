import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { boundedJsonByteLength, MAX_TOOL_DETAILS_BYTES, toolDetailsContentSchema, type ToolDetailsContent,
  type ToolRef } from "@pi-deck/protocol/session";
import { PUBLISHED_FILE_TOOL_NAME } from "../files/publications.js";
import { MarkerSchemaV2, TIMELINE_MARKER_NAME } from "./marker.js";
import type { TimelineRuntime } from "./runtime.js";
import { assistantCallEntries, nativeToolCalls } from "./tool_lifecycle.js";
import { toolDetailResult } from "./tool_detail_result.js";
import { toolDetailStore } from "./tool_detail_store.js";

export type DetailResult = { content: ToolDetailsContent } | { code: "not_found" | "unavailable" | "too_large"; terminal: boolean };

/** Worker IPC 只取正在生成的有界预览，不投影历史、不解析原生正式结果。 */
export function liveToolPreview(manager: SessionManager, timeline: TimelineRuntime, groupId: string, ref: ToolRef) {
  const unavailable = { code: "unavailable", terminal: false } as const;
  if (timeline.currentGroupId !== groupId) return unavailable;
  const content = toolDetailStore.get(timeline.detailKey(ref));
  if (content?.source !== "preview" || !content.limited) return unavailable;
  const entry = manager.getBranch().find(item => item.id === ref.call_entry_id);
  if (entry?.type !== "custom" || entry.customType !== TIMELINE_MARKER_NAME) return unavailable;
  const marker = MarkerSchemaV2.safeParse(entry.data).data;
  return marker?.kind === "assistant" && marker.group_id === groupId ? { content } : unavailable;
}

/** 只读当前真实原生分支；不查文件、不执行工具、不缓存最终结果。 */
export function sessionToolDetails(manager: SessionManager, ref: ToolRef): DetailResult {
  const branch = manager.getBranch();
  const ids = assistantCallEntries(branch);
  let found = false;
  let args: unknown;
  let tool = "";
  for (const entry of branch) {
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role === "assistant") {
      const call = nativeToolCalls(message.content).find((item) => item.id === ref.tool_call_id);
      if (found && call) return { code: "unavailable", terminal: true };
      if (ids.get(entry.id) !== ref.call_entry_id || !call) continue;
      found = true;
      args = call.args;
      tool = call.tool;
    } else if (found && message.role === "toolResult" && message.toolCallId === ref.tool_call_id) {
      if (args === undefined || message.content === undefined) return { code: "unavailable", terminal: true };
      const content = { tool_ref: ref, tool, source: "session", status: message.isError ? "error" : "complete",
        args: tool === PUBLISHED_FILE_TOOL_NAME ? {} : args, result: toolDetailResult(tool, message), limited: false };
      if (boundedJsonByteLength(content, MAX_TOOL_DETAILS_BYTES) === null) return { code: "too_large", terminal: true };
      const parsed = toolDetailsContentSchema.safeParse(content);
      return parsed.success ? { content: parsed.data } : { code: "unavailable", terminal: true };
    }
  }
  return { code: found ? "unavailable" : "not_found", terminal: false };
}
