import { canonicalBase64Bytes, type OwnerRoute, type RouteToOwner } from "@pi-deck/protocol/outer";
import { TOOL_DETAILS_CAPABILITY } from "@pi-deck/protocol/session";
import { expect, test } from "vitest";
import { encodeBase64 } from "../pi-deck/encoding";
import { decodeClientFrameV2, encodeServerFrameV2 } from "../pi-deck/protocol-v2/codec";
import type { ServerFrame } from "../pi-deck/protocol-v2/frames";
import type { RelayClient } from "../pi-deck/relay-client";
import { requestSessionName } from "./session-name-action";

const TARGET = { deviceId: "device", endpointId: "slot", runtimeInstanceId: "runtime", sessionId: "session" };
const CHANNEL = "rename-channel";
const LEAF = "latest-leaf";
const HELLO = "hello-id";
const RENAME = "rename-id";

function beginRename() {
  const routes: OwnerRoute[] = [];
  const listeners = new Set<(route: RouteToOwner) => void>();
  const relay = {
    state: "open", ownerId: "owner",
    on(event: string, callback: (route: RouteToOwner) => void) {
      if (event === "route") listeners.add(callback);
      return () => listeners.delete(callback);
    },
    sendRoute(route: OwnerRoute) { routes.push(route); return true; },
  } as unknown as RelayClient;
  const ids = [HELLO, RENAME];
  const abort = new AbortController();
  const result = requestSessionName({ relay, target: TARGET, name: "  Next review  ", channelId: CHANNEL,
    nextId: () => ids.shift()!, authorize: () => true, signal: abort.signal, timeoutMs: 1_000 });
  const receive = (frame: ServerFrame) => {
    const route = { ...routes[0], target_owner_id: relay.ownerId, delivery_id: "delivery", ct: encodeBase64(encodeServerFrameV2(frame), "standard") };
    for (const callback of listeners) callback(route);
  };
  const frames = () => routes.map(({ ct }) => decodeClientFrameV2(canonicalBase64Bytes(ct)!));
  return { result, abort, receive, frames, routes, listeners };
}

const READY = {
  protocol_version: 2, type: "session_ready", target_channel_id: CHANNEL, in_reply_to: HELLO, session_id: TARGET.sessionId,
  leaf_id: LEAF, head_seq: 0, self_sender_ref: "user", tool_details: TOOL_DETAILS_CAPABILITY,
} satisfies ServerFrame;

test("uses one temporary channel and the verified leaf, accepting only a matching rename receipt", async () => {
  const { result, abort, receive, frames, routes, listeners } = beginRename();
  const checked = expect(result).resolves.toEqual({ name: "Next review", leafId: LEAF });
  try {
    expect(frames()).toEqual([{ protocol_version: 2, type: "session_hello", id: HELLO, channel_id: CHANNEL, tool_details: TOOL_DETAILS_CAPABILITY }]);
    receive({ ...READY, target_channel_id: "other-channel" });
    expect(frames()).toHaveLength(1);
    receive(READY);
    receive(READY);
    expect(frames().slice(1)).toEqual([{ protocol_version: 2, type: "session_name_set", id: RENAME, channel_id: CHANNEL,
      session_id: TARGET.sessionId, leaf_id: LEAF, session_name: "Next review" }]);
    expect(routes).toEqual(routes.map(() => expect.objectContaining({ purpose: "session", device_id: TARGET.deviceId,
      target: { kind: "session", endpoint_id: TARGET.endpointId, runtime_instance_id: TARGET.runtimeInstanceId } })));
    const ack = { protocol_version: 2, type: "action_ok", target_channel_id: CHANNEL, in_reply_to: RENAME, action: "session_name_set",
      session_id: TARGET.sessionId, session_name: "Next review" } satisfies ServerFrame;
    receive({ ...ack, session_id: "another-session", session_name: "Wrong name" });
    expect(listeners.size).toBe(1);
    receive(ack);
    await checked;
    expect(listeners.size).toBe(0);
  } finally {
    abort.abort();
    await checked;
  }
});

test.each([
  { session_id: "different-session" }, { tool_details: undefined },
])("does not send a rename when a same-channel hello fails to confirm %j", async (override) => {
  const { result, abort, receive, frames, listeners } = beginRename();
  const checked = expect(result).rejects.toThrow("Session rename was not confirmed");
  try {
    receive({ ...READY, ...override });
    await checked;
    expect(frames().map(({ type }) => type)).toEqual(["session_hello"]);
    expect(listeners.size).toBe(0);
  } finally {
    abort.abort();
    await checked;
  }
});
