import { z } from "zod";
import { compareProductVersions, parseProductVersion } from "./version.js";

export const RELEASE_WINDOW = 5;
const MAX_CATALOG_BYTES = 128 * 1024;
const INVALID_CATALOG = "Invalid release catalog";
const RELEASE_CHANNELS = ["preview", "stable"] as const;
export const releaseChannelSchema = z.enum(RELEASE_CHANNELS);
export type ReleaseChannel = z.infer<typeof releaseChannelSchema>;

export const positiveSafeIntegerSchema = z.int().positive();
const commitSha = z.string().regex(/^[0-9a-f]{40}$/).refine((value) => /[1-9a-f]/.test(value));
const sha256 = z.string().regex(/^[0-9a-f]{64}$/).refine((value) => /[1-9a-f]/.test(value));
const product = z.strictObject({
  version: z.string(),
  sha: commitSha,
  pwa: positiveSafeIntegerSchema,
  relay: positiveSafeIntegerSchema,
  host: positiveSafeIntegerSchema,
});
const build = { id: positiveSafeIntegerSchema, input: sha256, outer: positiveSafeIntegerSchema };
const peerBuild = { ...build, control: positiveSafeIntegerSchema, session: positiveSafeIntegerSchema };
const artifact = z.strictObject({ sha256, bytes: positiveSafeIntegerSchema });
const architectures = { arm64: artifact, x64: artifact };
const channelProducts = z.array(product).max(RELEASE_WINDOW);
const catalogSchema = z.strictObject({
  schema: z.literal(1),
  generation: positiveSafeIntegerSchema,
  channels: z.strictObject({ preview: channelProducts, stable: channelProducts }),
  builds: z.strictObject({
    pwa: z.array(z.strictObject({ ...peerBuild, cache: positiveSafeIntegerSchema, indexSha256: sha256 })),
    relay: z.array(z.strictObject({ ...build, imageSha256: sha256 })),
    host: z.array(z.strictObject({ ...peerBuild, data: positiveSafeIntegerSchema, payloads: z.strictObject(architectures) })),
  }),
  downloads: z.array(z.strictObject({
    host: positiveSafeIntegerSchema, channel: releaseChannelSchema, version: z.string(), sha: commitSha, ...architectures,
  })),
});

export type ReleaseCatalog = z.infer<typeof catalogSchema>;
export type ReleaseDownload = ReleaseCatalog["downloads"][number];

function byId<T extends { id: number }>(builds: readonly T[]): Map<number, T> {
  return new Map(builds.map((entry) => [entry.id, entry]));
}

function downloadKey(host: number, channel: ReleaseChannel): string {
  return `${host}/${channel}`;
}

function isDownloadSourceValid(download: ReleaseDownload, products: ReleaseCatalog["channels"][ReleaseChannel]): boolean {
  const { host, channel, version, sha } = download;
  const { rc } = parseProductVersion(version);
  if ((channel === "preview") !== (rc !== undefined)) return false;
  if (products.some((entry) => entry.host === host && compareProductVersions(version, entry.version) > 0)) return false;
  const source = products.find((entry) => entry.version === version);
  if (source) return source.host === host && source.sha === sha;
  // 承载版本不在可核对的窗口里时，必须确实早于已满的窗口。
  return products.length === RELEASE_WINDOW && compareProductVersions(version, products[RELEASE_WINDOW - 1].version) < 0;
}

function isCompleteCatalog(catalog: ReleaseCatalog): boolean {
  if (catalog.channels.preview.length + catalog.channels.stable.length === 0) return false;

  const pwa = byId(catalog.builds.pwa);
  const relay = byId(catalog.builds.relay);
  const host = byId(catalog.builds.host);
  if (pwa.size !== catalog.builds.pwa.length || relay.size !== catalog.builds.relay.length ||
      host.size !== catalog.builds.host.length) return false;

  const usedPwa = new Set<number>();
  const usedRelay = new Set<number>();
  const usedHost = new Set<number>();
  const downloadKeys = new Set<string>();
  for (const channel of RELEASE_CHANNELS) {
    let previousVersion: string | undefined;
    for (const entry of catalog.channels[channel]) {
      const { rc } = parseProductVersion(entry.version);
      if ((channel === "preview") !== (rc !== undefined)) return false;
      if (previousVersion !== undefined && compareProductVersions(previousVersion, entry.version) <= 0) return false;
      previousVersion = entry.version;

      const pwaBuild = pwa.get(entry.pwa);
      const relayBuild = relay.get(entry.relay);
      const hostBuild = host.get(entry.host);
      if (!pwaBuild || !relayBuild || !hostBuild) return false;
      if (pwaBuild.outer !== relayBuild.outer || pwaBuild.outer !== hostBuild.outer ||
          pwaBuild.control !== hostBuild.control || pwaBuild.session !== hostBuild.session) return false;
      usedPwa.add(entry.pwa);
      usedRelay.add(entry.relay);
      usedHost.add(entry.host);
      downloadKeys.add(downloadKey(entry.host, channel));
    }
  }

  const downloadVersions = new Set<string>();
  return usedPwa.size === pwa.size && usedRelay.size === relay.size && usedHost.size === host.size &&
    downloadKeys.size === catalog.downloads.length && catalog.downloads.every((download) => {
      const { host, channel, version } = download;
      if (downloadVersions.has(version) || !downloadKeys.delete(downloadKey(host, channel)) ||
          !isDownloadSourceValid(download, catalog.channels[channel])) return false;
      downloadVersions.add(version);
      return true;
    });
}

export function parseCatalog(value: unknown): ReleaseCatalog {
  try {
    const parsed = catalogSchema.safeParse(value);
    if (parsed.success && isCompleteCatalog(parsed.data)) return parsed.data;
  } catch {
    // 目录不可信，不向调用者暴露校验细节或输入中的内容。
  }
  throw new Error(INVALID_CATALOG);
}

export function decodeCatalog(json: string): ReleaseCatalog {
  if (typeof json !== "string") throw new Error(INVALID_CATALOG);
  if (json.length > MAX_CATALOG_BYTES || new TextEncoder().encode(json).byteLength > MAX_CATALOG_BYTES) {
    throw new Error("Release catalog exceeds size limit");
  }

  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error(INVALID_CATALOG);
  }
  return parseCatalog(value);
}
