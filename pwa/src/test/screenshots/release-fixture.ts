import { CONTROL_VERSION } from "@pi-air/protocol/control";
import { parseCatalog } from "@pi-air/protocol/release";
import type { ReleaseRuntime } from "@/release/runtime";

export function releaseFixture() {
  const base = { id: 3, input: "1".repeat(64), outer: 5 };
  const peer = { ...base, control: CONTROL_VERSION, session: 3 };
  const record = { pwa: 3, host: 3, relay: 3, sha: "a".repeat(40) };
  const carrier = { ...record, version: "1.0.0" };
  const stable = { ...record, version: "1.0.1", sha: "b".repeat(40) };
  const preview = { ...record, version: "1.0.0-rc.5" };
  const payloads = {
    arm64: { sha256: "fa42c5de9013786b".repeat(4), bytes: 78_500_000 },
    x64: { sha256: "d3ba5fd91234e076".repeat(4), bytes: 79_600_000 },
  };
  const indexSha256 = "3".repeat(64);
  const catalog = parseCatalog({ schema: 1, generation: 5,
    channels: { stable: [stable, carrier], preview: [preview] },
    builds: { pwa: [{ ...peer, cache: 1, indexSha256 }], relay: [{ ...base, imageSha256: "4".repeat(64) }], host: [{ ...peer, data: 1, payloads }] },
    downloads: [
      { channel: "preview", host: preview.host, version: preview.version, sha: preview.sha, ...payloads },
      { channel: "stable", host: carrier.host, version: carrier.version, sha: carrier.sha, ...payloads },
    ],
  });
  return { catalog, offline: true, check: async () => catalog, select: async () => { throw new Error("仅供展示"); },
    selection: { ...stable, channel: "stable", cache: 1, generation: 5, cacheName: "demo", indexSha256 } } satisfies ReleaseRuntime;
}
