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

// 已发布附件不可改名。只看首次承载 ZIP 的版本，不随目录窗口或页面版本变化。
const LEGACY_PREVIEW = new Set([
  "1.0.0-rc.3", "1.0.0-rc.4", "1.0.0-rc.5", "1.0.0-rc.6", "1.0.0-rc.7", "1.0.0-rc.8", "1.0.0-rc.9",
]);
type DownloadKey = Pick<ReleaseDownload, "host" | "channel" | "version">;

export function downloadName(entry: DownloadKey, arch: DownloadArch): string {
  const host = entry?.host;
  const channel = entry?.channel;
  if (!positiveSafeIntegerSchema.safeParse(host).success || !releaseChannelSchema.safeParse(channel).success ||
      (arch !== "arm64" && arch !== "x64")) throw new Error("Invalid release download");
  const version = entry.version;
  if ((channel === "preview") !== (parseProductVersion(version).rc !== undefined)) throw new Error("Invalid release download");
  const label = LEGACY_PREVIEW.has(version) ? `${host}-${channel}` : version;
  return `pi-air-host-${label}-darwin-${arch}.zip`;
}

export function downloadUrl(
  repo: ReleaseRepository, entry: DownloadKey, arch: DownloadArch,
): string {
  if (!RELEASE_REPOSITORIES.includes(repo)) throw new Error("Invalid release repository");
  const name = downloadName(entry, arch);
  const tag = releaseTag(entry.version);
  return `https://github.com/${repo}/releases/download/${tag}/${name}`;
}
