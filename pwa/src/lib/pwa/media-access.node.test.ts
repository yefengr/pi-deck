import { describe, expect, it } from "vitest";
import type { SlotSummary } from "@pi-air/protocol/control";
import { mediaSlotState, resolveMediaAccess, type MediaProof } from "./media-access";
import type { UnifiedSession } from "./unified-sessions";

const scope = { deviceId: "device", endpointId: "slot", sessionId: "session" };
const key = "owner/pair/device/slot/session";
const proof = (patch: Partial<MediaProof> = {}): MediaProof => ({
  source: {}, client: {}, leafId: "leaf", placement: "project/worktree", current: () => true, ...patch,
});

describe("delivery media access", () => {
  it("does not promote a local preview or a late history reply; a current proof can be retained until fresh verification", () => {
    const initial = proof();
    const first = resolveMediaAccess(null, key, null, false);
    expect(first).toEqual({ access: "blocked", grant: null, reset: false });
    expect(resolveMediaAccess(first.grant, key, proof({ current: () => false }), false).access).toBe("blocked");
    const verified = resolveMediaAccess(first.grant, key, initial, false);
    expect(verified.access).toBe("online");
    const retained = resolveMediaAccess(verified.grant, key, proof({ current: () => false }), false);
    expect(retained).toEqual({ access: "retained", grant: verified.grant, reset: false });
    const reconnected = resolveMediaAccess(retained.grant, key, proof({ leafId: "new-leaf", managedContinuity: true }), false);
    expect(reconnected).toMatchObject({ access: "online", reset: false });
  });

  it("clears permission for known invalidation and never retains across Owner, pairing, slot, or session", () => {
    const { grant } = resolveMediaAccess(null, key, proof(), false);
    expect(resolveMediaAccess(grant, key, null, true)).toEqual({ access: "blocked", grant: null, reset: true });
    for (const target of ["other/pair/device/slot/session", "owner/new/device/slot/session", "owner/pair/device/other/session", "owner/pair/device/slot/other"]) {
      expect(resolveMediaAccess(grant, target, null, false).access).toBe("blocked");
    }
    expect(resolveMediaAccess(grant, key, null, false, "moved/project")).toMatchObject({ access: "blocked", reset: true });
    expect(resolveMediaAccess(grant, key, proof({ leafId: "replacement", managedContinuity: false }), false)).toMatchObject({ access: "online", reset: true });
  });
});

describe("delivery slot validity", () => {
  const slot = { slot_id: "slot", session_id: "session", project_id: "project", state: "stopped" } as const;
  const row = { ...scope, slotId: slot.slot_id, slot, liveness: "stopped" } as UnifiedSession;
  const read = { controlReady: true, slotsLoaded: true, slotsLoading: false, slotError: null, projectError: null,
    projectsLoading: false, slots: [slot as SlotSummary], projects: [{ project_id: "project", name: "Project" }] };
  it("keeps a normal refresh separate from a removed, replaced, unknown or unauthorized slot", () => {
    expect(mediaSlotState(scope, read, row, true)).toBe("current");
    // discovery 已宣布本槽位启动，旧槽位页仍是 stopped。其他槽位变更不能中断本会话的下载。
    expect(mediaSlotState(scope, { ...read, slotsLoading: true }, row, true, "new-runtime")).toBe("pending");
    expect(mediaSlotState(scope, { ...read, slotsLoading: true }, row, true)).toBe("current");
    expect(mediaSlotState(scope, read, { ...row, slot: { ...slot } as SlotSummary }, true)).toBe("pending");
    expect(mediaSlotState(scope, { ...read, slots: [], slotsLoading: true }, undefined, true)).toBe("pending");
    expect(mediaSlotState(scope, { ...read, slots: [], slotCursor: "more" }, undefined, true)).toBe("pending");
    expect(mediaSlotState(scope, { ...read, slots: [] }, undefined, true)).toBe("invalid");
    expect(mediaSlotState(scope, { ...read, projects: [] }, row, true)).toBe("invalid");
    expect(mediaSlotState(scope, { ...read, slotError: "unauthorized" }, row, true)).toBe("invalid");
    expect(mediaSlotState(scope, { ...read, slots: [{ ...slot, session_id: "replaced" } as SlotSummary] }, row, true)).toBe("invalid");
    expect(mediaSlotState(scope, { ...read, slots: [{ ...slot, state: "unknown" } as SlotSummary] }, row, true)).toBe("invalid");
  });

  it("requires a matching formal runtime for the live path", () => {
    const active = { ...read, slots: [{ ...slot, state: "running", runtime_instance_id: "runtime" } as SlotSummary] };
    expect(mediaSlotState(scope, active, undefined, false)).toBe("pending");
    expect(mediaSlotState(scope, active, undefined, false, "stale-runtime")).toBe("pending");
    expect(mediaSlotState(scope, active, undefined, false, "runtime")).toBe("current");
  });
});
