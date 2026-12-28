import { positiveSafeIntegerSchema, releaseChannelSchema, type ReleaseCatalog, type ReleaseChannel } from "./catalog.js";

export function selectRelay(
  catalog: ReleaseCatalog,
  channel: ReleaseChannel,
  outer: number,
): ReleaseCatalog["builds"]["relay"][number] | undefined {
  if (!releaseChannelSchema.safeParse(channel).success || !positiveSafeIntegerSchema.safeParse(outer).success) {
    throw new Error("Invalid release route");
  }
  // 输入为已验证目录，产品顺序与构建编号互不相关。
  for (const entry of catalog.channels[channel]) {
    const relay = catalog.builds.relay.find(({ id }) => id === entry.relay);
    if (!relay) throw new Error("Invalid release catalog");
    if (relay.outer === outer) return relay;
  }
  return undefined;
}

export function downloadPath(host: number, channel: ReleaseChannel, arch: "arm64" | "x64"): string {
  if (!positiveSafeIntegerSchema.safeParse(host).success || !releaseChannelSchema.safeParse(channel).success ||
      (arch !== "arm64" && arch !== "x64")) throw new Error("Invalid release download path");
  return `/downloads/${host}/${channel}/${arch}.zip`;
}
