export const DEFAULT_RELAY_PORT = 3000;

export const DEFAULT_RELAY_LIMITS = Object.freeze({
  maxFrameBytes: 4 * 1024 * 1024,
  maxBufferedBytes: 8 * 1024 * 1024,
  maxTotalBufferedBytes: 64 * 1024 * 1024,
  maxConnections: 256,
  maxPendingAuth: 32,
  maxDeviceRecords: 4096,
  helloTimeoutMs: 5_000,
  authTimeoutMs: 5_000,
  registrationTimeoutMs: 5_000,
  heartbeatIntervalMs: 25_000,
  creditTimeoutMs: 15_000,
  shutdownTimeoutMs: 5_000,
});

export type RelayLimits = { [K in keyof typeof DEFAULT_RELAY_LIMITS]: number };

export function resolveRelayLimits(overrides: Partial<RelayLimits> = {}): RelayLimits {
  const limits: RelayLimits = { ...DEFAULT_RELAY_LIMITS, ...overrides };
  for (const key of Object.keys(DEFAULT_RELAY_LIMITS) as (keyof RelayLimits)[]) {
    const value = limits[key];
    if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) throw new Error(`invalid relay limit: ${key}`);
  }
  if (limits.maxPendingAuth > limits.maxConnections || limits.maxBufferedBytes > limits.maxTotalBufferedBytes) {
    throw new Error("inconsistent relay limits");
  }
  if (limits.maxFrameBytes > DEFAULT_RELAY_LIMITS.maxFrameBytes) throw new Error("physical frame limit exceeds protocol");
  return limits;
}

export function loadCliConfig(env: NodeJS.ProcessEnv = process.env) {
  const raw = env.PI_AIR_RELAY_PORT ?? String(DEFAULT_RELAY_PORT);
  if (!/^(?:0|[1-9][0-9]*)$/.test(raw) || Number(raw) > 65_535) throw new Error("invalid relay port");
  const build = env.PI_AIR_RELAY_BUILD ?? "0";
  const relayBuild = Number(build);
  if (!/^(?:0|[1-9][0-9]*)$/.test(build) || !Number.isSafeInteger(relayBuild)) throw new Error("invalid relay build");
  return { port: Number(raw), host: env.PI_AIR_RELAY_HOST ?? "127.0.0.1", relayBuild };
}
