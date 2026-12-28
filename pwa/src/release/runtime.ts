import type { ReleaseCatalog, ReleaseChannel } from "@pi-air/protocol/release";
import type { Selection } from "./store-record";

export type ReleaseRuntime = {
  selection: Selection;
  offline: boolean;
  catalog: ReleaseCatalog | null;
  check(): Promise<ReleaseCatalog>;
  select(channel: ReleaseChannel, version: string): Promise<void>;
};

declare global {
  interface Window { __PI_AIR_RELEASE__?: ReleaseRuntime }
}

export function releaseRuntime() {
  return typeof window === "undefined" ? undefined : window.__PI_AIR_RELEASE__;
}
