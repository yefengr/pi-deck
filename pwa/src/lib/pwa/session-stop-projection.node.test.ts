import { describe, expect, test } from "vitest";
import type { SlotSummary } from "@pi-deck/protocol/control";
import type { DiscoveredDevice } from "../pi-deck/device-discovery";
import { isStoppedResult, SessionStopProjection } from "./session-stop-projection";
import { buildUnifiedSessions } from "./unified-sessions";

const deviceId = "device";
const stopped: SlotSummary = { slot_id: "slot", project_id: "project", session_id: "session", state: "stopped" };
const r1: SlotSummary = { ...stopped, runtime_instance_id: "r1", state: "ready" };
const r2: SlotSummary = { ...stopped, runtime_instance_id: "r2", state: "starting" };
const discover = (runtime?: string): DiscoveredDevice => ({ deviceId, controlRuntimeId: "control", endpoints: runtime === undefined ? [] : [
  { endpoint_id: r1.slot_id, runtime_instance_id: runtime, metadata: { name: "Session", working: true } },
] });

function project(stops: SessionStopProjection, slots: SlotSummary[], device: DiscoveredDevice) {
  return buildUnifiedSessions({ devices: [{ deviceId }], onlineDevices: new Map([[deviceId, device]]), histories: [],
    reads: new Map([[deviceId, { controlRuntimeId: "control", controlReady: true, slots, projects: [], pendingStops: stops.pendingSlots, stoppedRuntimes: stops.residualRuntimes }]]),
  });
}

describe("instance stop projection", () => {
  test("optimism is not resume permission, including a temporarily absent paged slot or early list result", () => {
    const stops = new SessionStopProjection();
    const token = stops.begin(r1)!;
    for (const slots of [[], [stopped], [r1]]) {
      const groups = project(stops, slots, discover("r1"));
      expect(groups.online).toEqual([]);
      expect(groups.offline).toEqual([expect.objectContaining({ stopPending: true, stopRuntimeId: "r1", liveness: "stopped", canResume: false, canStop: false, working: false })]);
    }
    const settled = stops.finish(r1, token, stopped, [], discover("r1"));
    expect(project(stops, settled, discover("r1")).offline[0]).toMatchObject({ canResume: true, canStop: false, liveness: "stopped" });
    expect(project(stops, settled, discover("r1")).online).toEqual([]);
    stops.observeDiscovery(discover("r2"));
    expect(project(stops, settled, discover("r2")).online[0].endpoint?.runtime_instance_id).toBe("r2");
    expect(project(stops, settled, discover("r2")).offline[0].canResume).toBe(false);
  });

  test("an older list only loses the stop slot, and absence from a fresh first page does not remove it", () => {
    const stops = new SessionStopProjection();
    const before = stops.epoch;
    const token = stops.begin(r1)!;
    const settled = stops.finish(r1, token, stopped, [r1], discover());
    const other = { ...stopped, slot_id: "other" };
    expect(stops.mergePage(before, settled, [r1, other], false)).toEqual([other, stopped]);
    expect(stops.mergePage(stops.epoch, settled, [other], false)).toEqual([other, stopped]);
    expect(stops.mergePage(stops.epoch, settled, [r2], false)).toEqual([r2]);
  });

  test.each(["discovery", "list", "session"])("an observed replacement (%s) cannot be overwritten by the R1 result", (source) => {
    const stops = new SessionStopProjection();
    const r1Token = stops.begin(r1)!;
    const replacement = source === "session" ? { ...r1, session_id: "new-session" } : r2;
    if (source === "discovery") stops.observeDiscovery(discover("r2"));
    else stops.mergePage(stops.epoch, [r1], [replacement], false);
    expect(stops.pendingSlots).toEqual([]);
    expect(stops.finish(r1, r1Token, stopped, [replacement], discover())).toEqual([replacement]);
    expect(stops.residualRuntimes.size).toBe(0);
  });

  test("a late operation token and malformed success cannot authorize resume", () => {
    const stops = new SessionStopProjection();
    const stale = stops.begin(r1)!;
    expect(stops.finish(r1, stale, null, [r1], discover("r1"))).toEqual([r1]);
    const active = stops.begin(r1)!;
    expect(stops.finish(r1, stale, stopped, [r1], discover("r1"))).toEqual([r1]);
    expect(stops.pendingSlots).toEqual([r1]);
    for (const result of [r1, { ...stopped, project_id: "wrong" }, { ...stopped, session_id: "wrong" }, { ...stopped, slot_id: "wrong" }]) {
      expect(isStoppedResult(r1, result)).toBe(false);
    }
    expect(stops.finish(r1, active, r1, [r1], discover("r1"))).toEqual([r1]);
  });
});
