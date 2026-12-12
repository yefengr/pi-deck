import { describe, expect, test } from "vitest";
import { slotSummarySchema } from "../control/index.js";
import { decodeClientFrameV2, decodeServerFrameV2, encodeServerFrameV2, serverFrameTypes } from "./index.js";

const base = { type: "workspace_switch", protocol_version: 2, session_id: "source", leaf_id: null,
  operation_id: "operation", workspace_name: "demo", created: true } as const;
const completed = { ...base, status: "completed", target_session_id: "target" } as const;

describe("workspace lifecycle", () => {
  test("switch and continuation are separate outcomes for one operation", () => {
    expect(serverFrameTypes.has(base.type)).toBe(true);
    for (const frame of [{ ...base, status: "started" }, { ...base, status: "failed", code: "fork_retained" },
      completed, { ...completed, continuation: "started" }, { ...completed, continuation: "failed" }] as const) {
      expect(decodeServerFrameV2(encodeServerFrameV2(frame))).toEqual(frame);
      expect(() => decodeClientFrameV2(frame)).toThrow();
    }
  });
  test("a fresh handshake can identify the running continuation without projecting custom messages", () => {
    const ready = { type: "session_ready", protocol_version: 2, target_channel_id: "ch", session_id: "target", leaf_id: null,
      in_reply_to: "hello", self_sender_ref: "owner", head_seq: 0, continuation_group_id: "operation", tool_details: 1 } as const;
    expect(decodeServerFrameV2(encodeServerFrameV2(ready))).toEqual(ready);
    expect(() => decodeServerFrameV2({ ...ready, continuation_group_id: "" })).toThrow();
  });
  test("reject contradictory results, paths and unbounded error details", () => {
    for (const frame of [{ ...completed, target_session_id: "source" }, { ...base, status: "completed" },
      { ...completed, status: "started" }, { ...completed, code: "denied" }, { ...completed, workspace_name: "/tmp/repo" },
      { ...completed, path: "private" }, { ...base, status: "failed", code: "internal error" },
      { ...base, status: "failed", code: "denied", continuation: "failed" }]) {
      expect(() => decodeServerFrameV2(frame)).toThrow();
    }
  });
  test("registered workspaces require a kind, safe display name and availability", () => {
    const id = "29a1d434-171f-4c71-ae70-876e825a0830";
    const slot = { slot_id: id, project_id: id, session_id: id, state: "stopped" };
    const workspace = { kind: "worktree", name: "demo", available: false };
    expect(slotSummarySchema.parse(slot)).toEqual(slot);
    for (const kind of ["main", "worktree"]) {
      expect(slotSummarySchema.parse({ ...slot, workspace: { ...workspace, kind } }).workspace).toEqual({ ...workspace, kind });
    }
    for (const invalid of [{ name: "demo", available: true }, { ...workspace, kind: "branch" }, { ...workspace, available: undefined },
      { ...workspace, cwd: "secret" }, { ...workspace, name: "/tmp/demo" }]) {
      expect(slotSummarySchema.safeParse({ ...slot, workspace: invalid }).success).toBe(false);
    }
  });
});
