import type { OuterFrame } from "@pi-deck/protocol/outer";

export type {
  DeviceState,
  Endpoint,
  EndpointMetadata,
  OuterFrame,
  OwnerRoute,
  PairingTarget,
  RoutePurpose,
  RouteToOwner,
} from "@pi-deck/protocol/outer";

export type { Base64Variant } from "./encoding";

export interface OwnerKeyPair {
  /** Ed25519 seed. Keep this value in memory/IndexedDB only; never log it. */
  privateKey: Uint8Array;
  publicKey: Uint8Array;
}

export type { WireImage, ThinkingLevel, WireModel } from "@pi-deck/protocol/session";

export type RelayClientState = "idle" | "connecting" | "authenticating" | "open" | "closing" | "closed";

/** Relay downlink frames delivered through `on("control")`: everything except routes and challenges. */
export type ControlFrame = Extract<
  OuterFrame<"relayToOwner">,
  { type: "relay_info" | "device_state" | "device_offline" | "endpoint_upserted" | "endpoint_removed" | "pairing_target" | "route_ack" }
>;

/** Owner uplink business frames that are not routes. */
export type OwnerControlFrame = Extract<OuterFrame<"ownerToRelay">, { type: "resolve_pairing_code" | "subscribe_devices" }>;

export type ControlOutbound = OwnerControlFrame;
