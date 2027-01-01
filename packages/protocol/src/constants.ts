import { WIRE_VERSIONS } from "./wire-versions.js";

export const PROTOCOL_VERSION = WIRE_VERSIONS.session;
export const PAIRING_INVITE_TTL_MS = 300_000;
export const PAIR_TTL_MIN_MS = 10_000;
export const PAIR_TTL_MAX_MS = 300_000;
