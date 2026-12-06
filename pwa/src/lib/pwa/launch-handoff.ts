import type { SlotSummary } from "@pi-deck/protocol/control";
import { attachmentTargetKey, type AttachmentImportReceipt } from "./attachment-composer";
import type { TimelineScope } from "./timeline-runtime";

export type LaunchHandoff = {
  scope: TimelineScope;
  draftKey: string;
  draftRevision: number;
  receipt?: AttachmentImportReceipt;
};
export function launchScopeMatches(scope: TimelineScope | null, deviceId: string, slot: SlotSummary): scope is TimelineScope {
  return !!scope && scope.deviceId === deviceId && scope.endpointId === slot.slot_id &&
    scope.runtimeInstanceId === slot.runtime_instance_id && scope.sessionId === slot.session_id;
}
export function handoffScopeMatches(handoff: LaunchHandoff, scope: TimelineScope): boolean {
  return attachmentTargetKey(handoff.scope) === attachmentTargetKey(scope) && handoff.scope.channelId === scope.channelId;
}
export function launchDraftCanRollback(handoff: LaunchHandoff, text: string, drafts: Readonly<Record<string, string>>, revision: number): boolean {
  return handoff.draftRevision === revision && drafts[handoff.draftKey] === text;
}
