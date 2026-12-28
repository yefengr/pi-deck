import { z } from "zod";
import {
  ctSchema,
  endpointSchema,
  identitySchema,
  nonceSchema,
  pairingCodeSchema,
  safeIntegerSchema,
  signatureSchema,
  tokenSchema,
  uuidSchema,
} from "./fields.js";
import { LIMITS, PROTOCOL_VERSION } from "./limits.js";

export const DIRECTIONS = ["ownerToRelay", "relayToOwner", "hostToRelay", "relayToHost"] as const;
export type Direction = (typeof DIRECTIONS)[number];

function uniqueStrings(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

export const roleSchema = z.enum(["owner", "host"]);
const protocolVersionSchema = z.literal(PROTOCOL_VERSION);

export const helloOwnerSchema = z.strictObject({
  type: z.literal("hello"),
  protocol_version: protocolVersionSchema,
  role: z.literal("owner"),
  pubkey: identitySchema,
});
export const helloHostSchema = z.strictObject({
  type: z.literal("hello"),
  protocol_version: protocolVersionSchema,
  role: z.literal("host"),
  pubkey: identitySchema,
});
export const challengeSchema = z.strictObject({
  type: z.literal("challenge"),
  nonce: nonceSchema,
});
export const authSchema = z.strictObject({
  type: z.literal("auth"),
  sig: signatureSchema,
});

export const authorizedOwnerIdsSchema = z
  .array(identitySchema)
  .max(LIMITS.maxOwners)
  .refine(uniqueStrings, "authorized_owner_ids must not contain duplicates");

export const endpointsSchema = z
  .array(endpointSchema)
  .refine(
    (endpoints) => new Set(endpoints.map((endpoint) => endpoint.endpoint_id)).size === endpoints.length,
    "endpoint_id values must be unique",
  );

const innerVersionsShape = {
  control_version: safeIntegerSchema.min(1),
  session_version: safeIntegerSchema.min(1),
};
const hostDiscoveryShape = {
  ...innerVersionsShape,
  host_build: safeIntegerSchema,
};

export const deviceSnapshotSchema = z.strictObject({
  type: z.literal("device_snapshot"),
  control_runtime_id: uuidSchema,
  ...hostDiscoveryShape,
  acl_revision: safeIntegerSchema,
  authorized_owner_ids: authorizedOwnerIdsSchema,
  endpoints: endpointsSchema,
});

const snapshotAckBaseShape = {
  type: z.literal("device_snapshot_ack"),
  control_runtime_id: uuidSchema,
  acl_revision: safeIntegerSchema,
} as const;
export const deviceSnapshotAckSchema = z.union([
  z.strictObject({ ...snapshotAckBaseShape, accepted: z.literal(true) }),
  z.strictObject({
    ...snapshotAckBaseShape,
    accepted: z.literal(false),
    reason: z.enum(["stale", "limit", "conflict"]).optional(),
  }),
]);

export const endpointUpsertSchema = z.strictObject({
  type: z.literal("endpoint_upsert"),
  control_runtime_id: uuidSchema,
  endpoint: endpointSchema,
});
export const endpointRemoveSchema = z.strictObject({
  type: z.literal("endpoint_remove"),
  control_runtime_id: uuidSchema,
  endpoint_id: uuidSchema,
  runtime_instance_id: uuidSchema,
});
export const aclUpdateSchema = z.strictObject({
  type: z.literal("acl_update"),
  control_runtime_id: uuidSchema,
  acl_revision: safeIntegerSchema,
  authorized_owner_ids: authorizedOwnerIdsSchema,
});
export const aclAckSchema = z.strictObject({
  type: z.literal("acl_ack"),
  control_runtime_id: uuidSchema,
  acl_revision: safeIntegerSchema,
  applied: z.boolean(),
});

export const relayInfoSchema = z.strictObject({
  type: z.literal("relay_info"),
  version: z.string().min(1).max(64),
  relay_build: safeIntegerSchema,
});
export const subscribeDevicesSchema = z.strictObject({
  type: z.literal("subscribe_devices"),
  device_ids: z
    .array(identitySchema)
    .max(LIMITS.maxSubscriptions)
    .refine(uniqueStrings, "device_ids must not contain duplicates"),
});

const deviceOnlineStateSchema = z.strictObject({
  type: z.literal("device_state"),
  device_id: identitySchema,
  online: z.literal(true),
  control_runtime_id: uuidSchema,
  ...hostDiscoveryShape,
  endpoints: endpointsSchema,
});
const deviceOfflineStateSchema = z.strictObject({
  type: z.literal("device_state"),
  device_id: identitySchema,
  online: z.literal(false),
});
export const deviceStateSchema = z.union([deviceOnlineStateSchema, deviceOfflineStateSchema]);

export const deviceOfflineSchema = z.strictObject({
  type: z.literal("device_offline"),
  device_id: identitySchema,
  control_runtime_id: uuidSchema,
});
export const endpointUpsertedSchema = z.strictObject({
  type: z.literal("endpoint_upserted"),
  device_id: identitySchema,
  control_runtime_id: uuidSchema,
  endpoint: endpointSchema,
});
export const endpointRemovedSchema = z.strictObject({
  type: z.literal("endpoint_removed"),
  device_id: identitySchema,
  control_runtime_id: uuidSchema,
  endpoint_id: uuidSchema,
  runtime_instance_id: uuidSchema,
});

const pairingTargetNotFoundSchema = z.strictObject({
  type: z.literal("pairing_target"),
  in_reply_to: tokenSchema,
  found: z.literal(false),
});
const pairingTargetResolvedSchema = z.strictObject({
  type: z.literal("pairing_target"),
  in_reply_to: tokenSchema,
  device_id: identitySchema,
  control_runtime_id: uuidSchema,
  pair_attempt_id: uuidSchema,
  ...innerVersionsShape,
});
export const pairingTargetSchema = z.union([pairingTargetNotFoundSchema, pairingTargetResolvedSchema]);

export const resolvePairingCodeSchema = z.strictObject({
  type: z.literal("resolve_pairing_code"),
  request_id: tokenSchema,
  code: pairingCodeSchema,
});
export const pairingOfferSchema = z.strictObject({
  type: z.literal("pairing_offer"),
  control_runtime_id: uuidSchema,
  code: pairingCodeSchema,
  expires_at: safeIntegerSchema,
});

export const controlTargetSchema = z.strictObject({
  kind: z.literal("control"),
  control_runtime_id: uuidSchema,
});
export const sessionTargetSchema = z.strictObject({
  kind: z.literal("session"),
  endpoint_id: uuidSchema,
  runtime_instance_id: uuidSchema,
});
export const routeTargetSchema = z.union([controlTargetSchema, sessionTargetSchema]);

export const purposeSchema = z.enum(["pairing", "control", "session"]);
export const trafficClassSchema = z.enum(["control", "normal", "bulk"]);
export type TrafficClass = z.infer<typeof trafficClassSchema>;

export type RouteTarget = z.infer<typeof routeTargetSchema>;
export type RoutePurpose = z.infer<typeof purposeSchema>;

const routeBaseShape = {
  type: z.literal("route"),
  device_id: identitySchema,
  purpose: purposeSchema,
  target: routeTargetSchema,
  route_id: tokenSchema,
  traffic_class: trafficClassSchema,
  ct: ctSchema,
  pair_attempt_id: uuidSchema.optional(),
} as const;

type RouteBaseFrame = z.infer<z.ZodObject<typeof routeBaseShape>>;

function validateRouteDomain(route: RouteBaseFrame, ctx: z.RefinementCtx): void {
  const controlDomain = route.purpose !== "session";
  if (controlDomain !== (route.target.kind === "control")) {
    ctx.addIssue({
      code: "custom",
      path: ["target"],
      message: "purpose and target kind must use the same domain",
    });
  }
  if (controlDomain !== (route.traffic_class === "control")) {
    ctx.addIssue({
      code: "custom",
      path: ["traffic_class"],
      message: "only the control domain may use the control traffic class",
    });
  }
  if ((route.purpose === "pairing") !== (route.pair_attempt_id !== undefined)) {
    ctx.addIssue({
      code: "custom",
      path: ["pair_attempt_id"],
      message: "pair_attempt_id is required only for pairing",
    });
  }
}

export const ownerRouteSchema = z.strictObject(routeBaseShape).superRefine(validateRouteDomain);
export const hostRouteSchema = z.strictObject({ ...routeBaseShape, target_owner_id: identitySchema }).superRefine(validateRouteDomain);
export const routeToHostSchema = z.strictObject({ ...routeBaseShape, source_owner_id: identitySchema, delivery_id: tokenSchema }).superRefine(validateRouteDomain);
export const routeToOwnerSchema = z.strictObject({ ...routeBaseShape, target_owner_id: identitySchema, delivery_id: tokenSchema }).superRefine(validateRouteDomain);

export const routeAckSchema = z.strictObject({
  type: z.literal("route_ack"),
  route_id: tokenSchema,
  outcome: z.enum(["accepted", "busy", "stale", "closed", "denied"]),
});
export const routeCreditSchema = z.strictObject({
  type: z.literal("route_credit"),
  delivery_id: tokenSchema,
});

export const outerSchemas = {
  ownerToRelay: z.union([
    helloOwnerSchema,
    authSchema,
    resolvePairingCodeSchema,
    subscribeDevicesSchema,
    ownerRouteSchema,
    routeCreditSchema,
  ]),
  relayToOwner: z.union([
    challengeSchema,
    relayInfoSchema,
    deviceStateSchema,
    deviceOfflineSchema,
    endpointUpsertedSchema,
    endpointRemovedSchema,
    pairingTargetSchema,
    routeToOwnerSchema,
    routeAckSchema,
  ]),
  hostToRelay: z.union([
    helloHostSchema,
    authSchema,
    deviceSnapshotSchema,
    endpointUpsertSchema,
    endpointRemoveSchema,
    aclUpdateSchema,
    pairingOfferSchema,
    hostRouteSchema,
    routeCreditSchema,
  ]),
  relayToHost: z.union([
    challengeSchema,
    deviceSnapshotAckSchema,
    aclAckSchema,
    routeToHostSchema,
    routeAckSchema,
  ]),
} as const;

export type OuterFrame<D extends Direction> = z.infer<(typeof outerSchemas)[D]>;
export type Hello = z.infer<typeof helloOwnerSchema> | z.infer<typeof helloHostSchema>;
export type OwnerRoute = z.infer<typeof ownerRouteSchema>;
export type HostRoute = z.infer<typeof hostRouteSchema>;
export type RouteToHost = z.infer<typeof routeToHostSchema>;
export type RouteToOwner = z.infer<typeof routeToOwnerSchema>;
export type PairingTarget = z.infer<typeof pairingTargetSchema>;
export type DeviceState = z.infer<typeof deviceStateSchema>;
export type DeviceSnapshotAck = z.infer<typeof deviceSnapshotAckSchema>;
