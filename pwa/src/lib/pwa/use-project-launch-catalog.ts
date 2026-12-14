import { useLayoutEffect, useRef, useState } from "react";
import type { LaunchWireCommand, LaunchWireModel } from "@pi-deck/protocol/control";
import { ControlResponseError, type ControlClient } from "../control/control-client";

type LaunchScope = Readonly<{ selection?:import("@pi-deck/protocol/control").ProviderSelection; version?:number; deviceId: string; controlRuntimeId: string; projectId: string }>;
type GetControlClient = (deviceId: string) => ControlClient | null;
type ReadStatus = "idle" | "loading" | "ready" | "error";
type Launch = Awaited<ReturnType<ControlClient["inspectProjectLaunch"]>>;
type Binding = { scope: LaunchScope | null; client: ControlClient | null; selectionSeq: number };

type CatalogData = {
  launch: Launch | null;
  launchStatus: ReadStatus;
  models: LaunchWireModel[];
  modelsStatus: ReadStatus;
  modelsHasMore: boolean;
  commands: LaunchWireCommand[];
  commandsStatus: ReadStatus;
  commandsTruncated: boolean;
};

type Catalog = CatalogData & {
  selectionSeq: number;
  openModels: () => void;
  loadMoreModels: () => void;
  retryModels: () => void;
  openCommands: () => void;
  retryCommands: () => void;
};

const noop = () => {};
const EMPTY_CATALOG: Catalog = {
  selectionSeq: 0,
  launch: null, launchStatus: "idle",
  models: [], modelsStatus: "idle", modelsHasMore: false,
  commands: [], commandsStatus: "idle", commandsTruncated: false,
  openModels: noop, loadMoreModels: noop, retryModels: noop,
  openCommands: noop, retryCommands: noop,
};

function sameScope(a: LaunchScope | null, b: LaunchScope | null): boolean {
  return a === b || Boolean(a && b && a.deviceId === b.deviceId && a.controlRuntimeId === b.controlRuntimeId && a.projectId === b.projectId&&a.selection===b.selection&&a.version===b.version);
}

function loadCatalog(
  projectId: string,
  client: ControlClient,
  selectionSeq: number,
  isCurrent: () => boolean,
  publish: (catalog: Catalog) => void, selection?:import("@pi-deck/protocol/control").ProviderSelection,
): void {
  let nextCursor: string | undefined;
  let catalog: Catalog = {
    ...EMPTY_CATALOG,
    selectionSeq,
    openModels: () => { if (catalog.modelsStatus === "idle") void readModels(); },
    loadMoreModels: () => { if (nextCursor !== undefined) void readModels(nextCursor); },
    retryModels: () => { if (catalog.modelsStatus === "error") void readModels(nextCursor); },
    openCommands: () => { if (catalog.commandsStatus === "idle") void readCommands(); },
    retryCommands: () => { if (catalog.commandsStatus === "error") void readCommands(); },
  };

  function update(patch: Partial<CatalogData>): void {
    // 同步记录 in-flight 状态，避免同一轮渲染前多次点击重复发请求。
    catalog = { ...catalog, ...patch };
    publish(catalog);
  }

  async function inspect(): Promise<void> {
    update({ launchStatus: "loading" });
    try {
      const launch = selection ? await client.inspectProjectLaunch(projectId, selection) : await client.inspectProjectLaunch(projectId);
      if (isCurrent()) update({ launch, launchStatus: "ready" });
    } catch {
      if (isCurrent()) update({ launchStatus: "error" });
    }
  }

  async function readModels(cursor?: string): Promise<void> {
    if (!isCurrent() || catalog.modelsStatus === "loading") return;
    update({ modelsStatus: "loading" });
    try {
      let page;
      try {
        page = selection ? await client.listProjectModels(projectId, cursor, selection) : await client.listProjectModels(projectId, cursor);
      } catch (reason) {
        if (!isCurrent()) return;
        if (cursor === undefined || !(reason instanceof ControlResponseError) || reason.code !== "invalid_cursor") throw reason;
        cursor = nextCursor = undefined;
        update({ models: [], modelsHasMore: false });
        page = selection ? await client.listProjectModels(projectId, undefined, selection) : await client.listProjectModels(projectId);
      }
      if (!isCurrent()) return;
      const models = cursor === undefined ? page.items : [...new Map(
        [...catalog.models, ...page.items].map((model) => [JSON.stringify([model.provider, model.id]), model]),
      ).values()];
      nextCursor = page.next_cursor;
      update({ models, modelsStatus: "ready", modelsHasMore: nextCursor !== undefined });
    } catch {
      if (isCurrent()) update({ modelsStatus: "error" });
    }
  }

  async function readCommands(): Promise<void> {
    if (!isCurrent() || catalog.commandsStatus === "loading") return;
    update({ commandsStatus: "loading" });
    try {
      const { commands, truncated } = await client.listProjectCommands(projectId);
      if (isCurrent()) update({ commands, commandsTruncated: truncated, commandsStatus: "ready" });
    } catch {
      if (isCurrent()) update({ commandsStatus: "error" });
    }
  }

  void inspect();
}

/** 每轮选择只保留一份只读目录；不持久化，也不复用上一次选择的页或请求。 */
export function useProjectLaunchCatalog(scope: LaunchScope | null, getControlClient: GetControlClient): Catalog {
  const mounted = useRef(false);
  const getClient = useRef(getControlClient);
  const binding = useRef<Binding>({ scope: null, client: null, selectionSeq: 0 });
  const [snapshot, setSnapshot] = useState<{ scope: LaunchScope | null; catalog: Catalog }>({ scope: null, catalog: EMPTY_CATALOG });

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // getControlClient 的函数引用可保持不变，但共享控制通道会在提交时换实例。
  useLayoutEffect(() => {
    getClient.current = getControlClient;
    const client = scope ? getControlClient(scope.deviceId) : null;
    if (sameScope(scope, binding.current.scope) && client === binding.current.client) return;
    const next = { scope, client, selectionSeq: binding.current.selectionSeq + 1 };
    binding.current = next;
    const publish = (catalog: Catalog) => setSnapshot({ scope, catalog });
    if (!scope || !client) {
      publish({ ...EMPTY_CATALOG, selectionSeq: next.selectionSeq });
      return;
    }
    const isCurrent = () => mounted.current && binding.current === next && getClient.current(scope.deviceId) === client;
    loadCatalog(scope.projectId, client, next.selectionSeq, isCurrent, publish,scope.selection);
  });

  return sameScope(scope, snapshot.scope) ? snapshot.catalog : { ...EMPTY_CATALOG, selectionSeq: snapshot.catalog.selectionSeq + 1 };
}
