import { expect, test } from "vitest";
import { decodeOuter, OuterError } from "@pi-air/protocol/outer";
import { decodeRelayFrame, encodeOwnerFrame, parseRelayFrame } from "./protocol";

const deviceId = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";
const runtimeId = "22222222-2222-4222-8222-222222222222";

test("decodes strict Outer 4 owner challenge and discovery frames", () => {
  const challenge = decodeOuter("relayToOwner", '{"type":"challenge","nonce":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="}');
  expect(challenge).toEqual({ type: "challenge", nonce: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" });

  const frame = parseRelayFrame({
    type: "device_state",
    device_id: deviceId,
    online: true,
    control_runtime_id: runtimeId,
    control_version: 1, session_version: 2, host_build: 0,
    endpoints: [{
      endpoint_id: "11111111-1111-4111-8111-111111111111",
      runtime_instance_id: runtimeId,
      metadata: { name: "daemon", started_at: 1, working: true },
    }],
  });
  expect(frame).toMatchObject({ type: "device_state", control_version: 1, session_version: 2, host_build: 0 });
  const old = { ...frame } as Record<string, unknown>;
  delete old.control_version; delete old.session_version; delete old.host_build;
  expectOuterCode(() => parseRelayFrame(old), "schema");
});

function expectOuterCode(action: () => unknown, code: string): void {
  let thrown: unknown;
  try { action(); } catch (error) { thrown = error; }
  expect(thrown).toBeInstanceOf(OuterError);
  expect((thrown as OuterError).code).toBe(code);
}

test("rejects legacy route fields and wrong directions", () => {
  expectOuterCode(() => parseRelayFrame({
    type: "route",
    purpose: "session",
    device_id: "device",
    endpoint_id: "123e4567-e89b-42d3-a456-426614174001",
    runtime_instance_id: runtimeId,
    peer: "owner",
    ct: "opaque",
  }), "schema");

  expectOuterCode(() => decodeRelayFrame(JSON.stringify({ type: "route_credit", delivery_id: "delivery-1" })), "direction");
  expectOuterCode(() => encodeOwnerFrame({ type: "relay_info", version: "1.2.3" } as never), "direction");
});

test("decodes pairing target replies and rejects unknown fields", () => {
  const target = parseRelayFrame({
    type: "pairing_target",
    in_reply_to: "request-1",
    device_id: deviceId,
    control_runtime_id: runtimeId,
    pair_attempt_id: "33333333-3333-4333-8333-333333333333",
    control_version: 2, session_version: 3,
  });
  expect(target).toMatchObject({ type: "pairing_target", control_version: 2, session_version: 3 });
  expectOuterCode(() => parseRelayFrame({ type: "pairing_target", in_reply_to: "request-1", found: false, control_version: 1 }), "schema");

  expectOuterCode(() => parseRelayFrame({
    type: "device_offline",
    device_id: deviceId,
    control_runtime_id: runtimeId,
    extra: true,
  }), "schema");
});
