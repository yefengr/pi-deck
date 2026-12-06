import { describe, expect, test } from "vitest";
import { resolveNewSessionTarget, type NewSessionDevice } from "./new-session-workspace";

function computer(id: string, projectIds: string[] = [], overrides: Partial<NewSessionDevice> = {}): NewSessionDevice {
  return {
    device: { id: `local-${id}`, deviceId: id, nickname: id, relayUrl: "https://relay.example.test", pairedAt: "2026-01-01T00:00:00Z" },
    online: true,
    projects: projectIds.map((project_id) => ({ project_id, name: project_id })),
    loading: false,
    more: false,
    ...overrides,
  };
}

describe("resolveNewSessionTarget", () => {
  test("initial selection prefers an online computer with projects", () => {
    expect(resolveNewSessionTarget(null, [computer("offline", ["old"], { online: false }), computer("empty"), computer("ready", ["a", "b"])])).toEqual({ deviceId: "ready", projectId: "a" });
  });

  test("initial selection locks the first online computer when none has projects", () => {
    expect(resolveNewSessionTarget(null, [computer("offline", [], { online: false }), computer("first"), computer("second")])).toEqual({ deviceId: "first", projectId: null });
    expect(resolveNewSessionTarget(null, [])).toBeNull();
    expect(resolveNewSessionTarget(null, [computer("offline", ["old"], { online: false })])).toBeNull();
  });

  test.each([
    { online: false },
    { loading: true },
    { error: "unavailable" },
    {},
  ])("an explicit computer without projects remains locked: %j", (state) => {
    expect(resolveNewSessionTarget({ deviceId: "chosen", projectId: "gone" }, [computer("ready", ["a"]), computer("chosen", [], state)])).toEqual({ deviceId: "chosen", projectId: null });
  });

  test("an existing preferred project wins and a missing project uses the same computer's first project", () => {
    const devices = [computer("other", ["x"]), computer("chosen", ["a", "b"])];
    expect(resolveNewSessionTarget({ deviceId: "chosen", projectId: "b" }, devices)).toEqual({ deviceId: "chosen", projectId: "b" });
    expect(resolveNewSessionTarget({ deviceId: "chosen", projectId: null }, devices)).toEqual({ deviceId: "chosen", projectId: "a" });
    expect(resolveNewSessionTarget({ deviceId: "chosen", projectId: "gone" }, devices)).toEqual({ deviceId: "chosen", projectId: "a" });
  });

  test("an offline preferred computer keeps its project and a removed computer never falls through", () => {
    const devices = [computer("ready", ["a"]), computer("chosen", ["saved"], { online: false })];
    expect(resolveNewSessionTarget({ deviceId: "chosen", projectId: "saved" }, devices)).toEqual({ deviceId: "chosen", projectId: "saved" });
    expect(resolveNewSessionTarget({ deviceId: "removed", projectId: "saved" }, devices)).toBeNull();
  });
});
