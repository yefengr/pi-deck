import { readableSlot } from "./read-worktree-history";
import { workspaceReadOnly, type UnifiedSession } from "./unified-sessions";
import type { UnifiedSessionDeviceState } from "./use-unified-sessions";

export type MediaAccess = "online" | "retained" | "blocked";
export type MediaScope = { deviceId: string; endpointId: string; sessionId: string };
export type MediaProof = {
  source: object;
  client: object;
  leafId: string | null;
  placement: string;
  /** 停机历史在接管前核对了旧缓存的末条。 */
  managedContinuity?: boolean;
  current: () => boolean;
};
export type MediaGrant = { key: string; proof: MediaProof };
type SlotRead = Pick<UnifiedSessionDeviceState, "slots" | "slotsLoaded" | "slotsLoading" | "slotCursor" | "slotError" | "projectError"
  | "projectsLoading" | "projectCursor" | "controlReady" | "projects">;

/** 缺页、普通刷新或控制通道正在重建，不是槽位已移除的证据。 */
export function mediaSlotState(scope: MediaScope, read: SlotRead | undefined, row: UnifiedSession | undefined,
  history: boolean, liveRuntime?: string): "pending" | "current" | "invalid" {
  if (!read) return "pending";
  if (read.slotError === "unauthorized" || read.projectError === "unauthorized") return "invalid";
  const slot = read.slots.find(slot => slot.slot_id === scope.endpointId);
  if (slot && (slot.session_id !== scope.sessionId || slot.state === "unknown" || workspaceReadOnly(slot.workspace))) return "invalid";
  if (!slot && read.slotsLoaded && !read.slotsLoading && !read.slotError && !read.slotCursor) return "invalid";
  if (slot && read.controlReady && !read.projectsLoading && !read.projectCursor && !read.projects.some(project => project.project_id === slot.project_id)) return "invalid";
  if (!read.controlReady || !slot) return "pending";
  if (history) return !liveRuntime && readableSlot(row) === slot ? "current" : "pending";
  return liveRuntime && slot.runtime_instance_id === liveRuntime
    && (slot.state === "ready" || slot.state === "running") ? "current" : "pending";
}

export function resolveMediaAccess(previous: MediaGrant | null, key: string | null, proof: MediaProof | null, invalid: boolean, placement?: string) {
  const prior = previous?.key === key ? previous : null;
  const moved = !!prior && placement !== undefined && placement !== prior.proof.placement;
  const verified = proof?.current() ? proof : null;
  if (invalid || !key || moved && (!verified || verified.source === prior.proof.source)) {
    return { access: "blocked" as const, grant: null, reset: !!prior };
  }
  if (!verified) return { access: prior ? "retained" as const : "blocked" as const, grant: prior, reset: false };
  const reset = moved || !!prior && verified.source !== prior.proof.source && verified.managedContinuity === false
    && (prior.proof.leafId !== null || verified.leafId !== null);
  return { access: "online" as const, grant: { key, proof: verified }, reset };
}
