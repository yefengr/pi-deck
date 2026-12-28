import {
  positiveSafeIntegerSchema, releaseChannelSchema, type ReleaseCatalog, type ReleaseChannel, type ReleaseDownload,
} from "./catalog.js";
import { parseProductVersion } from "./version.js";

const RELEASE_REPOSITORIES = ["yefengr/pi-deck", "yefengr/pi-air"] as const;
export type ReleaseRepository = typeof RELEASE_REPOSITORIES[number];
type DownloadArch = "arm64" | "x64";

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

export function releaseTag(version: string): string {
  parseProductVersion(version);
  return `air-v${version}`;
}

export function downloadName(entry: Pick<ReleaseDownload, "host" | "channel">, arch: DownloadArch): string {
  const host = entry?.host;
  const channel = entry?.channel;
  if (!positiveSafeIntegerSchema.safeParse(host).success || !releaseChannelSchema.safeParse(channel).success ||
      (arch !== "arm64" && arch !== "x64")) throw new Error("Invalid release download");
  return `pi-air-host-${host}-${channel}-darwin-${arch}.zip`;
}

export function downloadUrl(
  repo: ReleaseRepository, entry: Pick<ReleaseDownload, "host" | "channel" | "version">, arch: DownloadArch,
): string {
  if (!RELEASE_REPOSITORIES.includes(repo)) throw new Error("Invalid release repository");
  const channel = entry?.channel;
  const name = downloadName({ host: entry?.host, channel }, arch);
  const tag = releaseTag(entry.version);
  if ((channel === "preview") !== tag.includes("-rc.")) throw new Error("Invalid release download");
  return `https://github.com/${repo}/releases/download/${tag}/${name}`;
}
