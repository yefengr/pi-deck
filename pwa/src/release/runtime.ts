import type { ReleaseCatalog, ReleaseChannel } from "@pi-air/protocol/release";
import type { Selection } from "./store-record";
import type { AppUpdateSafety } from "./worker-update-protocol";

export type ReleaseRuntime = {
  selection: Selection;
  offline: boolean;
  catalog: ReleaseCatalog | null;
  check(): Promise<ReleaseCatalog>;
  guardedSelect?: true;
  select(channel: ReleaseChannel, version: string, safety?: AppUpdateSafety): Promise<void>;
};

declare global {
  interface Window { __PI_AIR_RELEASE__?: ReleaseRuntime }
}

export function releaseRuntime() {
  return typeof window === "undefined" ? undefined : window.__PI_AIR_RELEASE__;
}
