import { WIRE_VERSIONS } from "../wire-versions.js";

/**
 * Outer v5 byte budgets and timing defaults.
 *
 * All byte budgets apply to the complete encoded wire frame, including fields
 * injected by the relay for the same business direction (for example
 * `source_owner_id` and `delivery_id`). `ct` stays opaque to the relay.
 */
export const LIMITS = {
  controlUpBytes: 4096,
  controlDownBytes: 65536,
  pairingBytes: 4096,
  sessionBytes: 4 * 1024 * 1024,
  envelopeBytes: 512 * 1024,
  maxOwners: 256,
  maxSubscriptions: 128,
  pairingTtlMs: 120_000,
  creditTimeoutMs: 15_000,
  heartbeatMs: 25_000,
} as const;

export type Limits = typeof LIMITS;

export const PROTOCOL_VERSION = WIRE_VERSIONS.outer;

/** Pairing TTL bounds in milliseconds (1..300 seconds). */
export const PAIRING_TTL_MIN_MS = 1_000;
export const PAIRING_TTL_MAX_MS = 300_000;
