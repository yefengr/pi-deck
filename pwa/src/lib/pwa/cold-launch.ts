import type { LaunchWireModel, ProviderSelection, SlotSummary } from "@pi-air/protocol/control";
import type { ThinkingLevel } from "@/lib/pi-air/types";
import type { LaunchConfiguration } from "./launch-configuration";
import type { TimelinePending } from "./timeline-runtime";
import type { ComposerAttachmentItem } from "@/components/pwa/attachment-cards";
import type { AttachmentImportReceipt, AttachmentComposerSnapshot } from "./attachment-composer";
import type { UnifiedSession } from "./unified-sessions";
import type { LocalCommand } from "./pending-command";

import type { LaunchPreview } from './use-project-launch-catalog';

// 草稿与首发共用一份配置摘要；模型和思考仍来自已有的发送选择，额度不复制。
export function launchDisplay(launch: LaunchPreview | null, model: LaunchWireModel | null,
  selection: ProviderSelection | undefined, confirmedChannel?: string) {
  const current = selection && selection.groupId === launch?.provider_selection?.groupId
    && selection.revision === launch.provider_selection.revision;
  return {
    branch: launch?.branch,
    group: current ? launch?.provider_preview : undefined,
    channel: current && model?.provider === 'pm' ? model.channel : undefined,
    quota: current && confirmedChannel ? { groupId: selection.groupId, channelId: confirmedChannel } : undefined,
  };
}

export type ColdLaunch = {
  display?: ReturnType<typeof launchDisplay>;
  key: string;
  createdAt: number;
  localCommand?: LocalCommand;
  projectId: string;
  projectName: string;
  worktree?: { id: string; name: string };
  deviceName: string;
  selection?: import('@pi-air/protocol/control').StartModelOptions;
  configuration: LaunchConfiguration;
  thinking: ThinkingLevel | null;
  phase: "launching" | "failed" | "unconfirmed";
  failure?: "shell_init_failed" | "shell_init_timeout" | "slot_unknown";
  /** 查账确认失败可解除未决标记，但只有匹配的直接成功才允许交接消息。 */
  unsettledRequest?: { id: string | null };
};

/** 冷草稿与导入回执都按原文件顺序建立。保持源条目 key，异步进度仅认本次导入的目标和 ID。 */
export function launchTiles(files: readonly File[], source: readonly ComposerAttachmentItem[], receipt: AttachmentImportReceipt | undefined,
  snapshot: AttachmentComposerSnapshot): ComposerAttachmentItem[] {
  return files.map((file, index) => {
    const tile = source[index] ?? { id: String(index), fileName: file.name, byteLength: file.size, status: "draft" as const };
    // 两侧移除同一件后，保留项按原顺序一一对应；回执仍是不可扩充的原始集合。
    const current = snapshot.items[index];
    const progress = receipt?.target === snapshot.target && current && receipt?.itemIds.includes(current.id) ? current : undefined;
    return progress ? { ...tile, status: progress.status, receivedBytes: progress.receivedBytes } : tile;
  });
}

export function coldLaunchMessage(cold: ColdLaunch, text: string): TimelinePending {
  return {
    kind: "pending", id: `pending:${cold.key}`, clientRequestId: cold.key, requestId: cold.key,
    text: text.trim(), localCommand: cold.localCommand, createdAt: cold.createdAt,
    delivery: cold.phase === "launching" ? "pending" : cold.phase === "failed" ? "failed" : "unknown_delivery",
    ...(cold.phase === "failed" ? { deliveryFailure: { code: "unavailable", retryable: cold.failure !== "slot_unknown" } } : {}),
  };
}

/** 只有直接回包建立槽位身份后才去重；发现先到时不按项目名隐藏任何真实行。 */
export function coldLaunchNavigation(rows: UnifiedSession[], deviceId: string, cold: ColdLaunch, slot?: SlotSummary) {
  const matches = (row: UnifiedSession) => slot?.runtime_instance_id !== undefined && row.deviceId === deviceId && row.endpointId === slot.slot_id
    && (row.slot?.runtime_instance_id ?? row.endpoint?.runtime_instance_id) === slot.runtime_instance_id
    && (row.sessionId === undefined || row.sessionId === slot.session_id);
  const real = rows.find(matches);
  if (real) return {
    selectedKey: real.key,
    sessions: rows.filter((row) => row === real || !matches(row)).map((row) => row === real
      ? { ...row, projectName: row.projectName ?? cold.projectName, launchWorktreeName: cold.worktree?.name, working: true } : row),
  };
  const key = `launch:${cold.key}`;
  const row: UnifiedSession = { key, deviceId, projectId: cold.projectId, title: cold.projectName, projectName: cold.projectName,
    launchWorktreeName: cold.worktree?.name, liveness: "online", canResume: false, liveReady: false, working: true, completedUnseen: false, hasLocalHistory: false };
  return { selectedKey: key, sessions: [row, ...rows] };
}
