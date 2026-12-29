import { sameSelection } from "../../release/store-record";
import { pageState } from "../../release/store-state";
import { readPushWorkspace, type PushWorkspace } from "./push-workspace";

export function pageMatchesPushWorkspace({ selection }: PushWorkspace): boolean {
  const state = pageState("pi-air");
  return !state.switching && sameSelection(state.lease?.selection ?? "legacy", selection);
}

export async function readPagePushWorkspace(deviceId?: string): Promise<PushWorkspace | null> {
  const workspace = await readPushWorkspace(deviceId);
  if (workspace && !pageMatchesPushWorkspace(workspace)) throw new Error("push_selection_changed");
  return workspace;
}
