import type { SlotSummary } from "@pi-air/protocol/control";
import { attachmentTargetKey, type AttachmentComposer, type AttachmentImportReceipt } from "./attachment-composer";
import type { TimelineScope } from "./timeline-runtime";

export type LaunchHandoff = {
  scope: TimelineScope;
  draftKey: string;
  receipt?: AttachmentImportReceipt;
};
type LaunchIdentity = Pick<TimelineScope, 'deviceId' | 'endpointId' | 'runtimeInstanceId' | 'sessionId'>;
export function launchScopeMatches<T extends LaunchIdentity>(scope: T | null, deviceId: string, slot: SlotSummary): scope is T {
  return !!scope && scope.deviceId === deviceId && scope.endpointId === slot.slot_id &&
    scope.runtimeInstanceId === slot.runtime_instance_id && scope.sessionId === slot.session_id;
}
export function handoffScopeMatches(handoff: LaunchHandoff, scope: TimelineScope): boolean {
  return attachmentTargetKey(handoff.scope) === attachmentTargetKey(scope) && handoff.scope.channelId === scope.channelId;
}

/** 前后台共用的附件导入门槛。调用者先确认启动直回、当前握手、同步以及手动预设的读回。 */
export function prepareLaunchAttachments(composer: AttachmentComposer, scope: TimelineScope, files: readonly File[],
  existing?: AttachmentImportReceipt, expectedRevision?: number):
  { state: "waiting" | "invalid" } | { state: "imported"; receipt: AttachmentImportReceipt } {
  const snapshot = composer.snapshotFor(scope);
  if (!snapshot || snapshot.capability.status === "checking" || snapshot.capability.status === "unknown") return { state: "waiting" };
  if (snapshot.capability.status !== "supported" || !snapshot.capability.uploadScope) return { state: "invalid" };
  if (existing) return composer.ownsImport(existing, scope) ? { state: "imported", receipt: existing } : { state: "invalid" };
  if (expectedRevision !== undefined && composer.revisionForScope(scope) !== expectedRevision) return { state: "invalid" };
  const receipt = composer.importEmptyDraftFor(scope, files, snapshot.capability.uploadScope);
  return receipt ? { state: "imported", receipt } : { state: "invalid" };
}
