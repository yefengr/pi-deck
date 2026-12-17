import { useLayoutEffect, useRef, useState } from "react";
import { projectLaunchSchema, type LaunchWireCommand, type LaunchWireModel, type ProviderSelection } from "@pi-deck/protocol/control";
import { getPwaDatabase, PROJECT_MODEL_PREFIX } from './db';
import { ControlResponseError, type ControlClient } from "../control/control-client";

type LaunchScope = Readonly<{ selection?: ProviderSelection; version?: number; pairedAt?: string; deviceId: string; controlRuntimeId: string; projectId: string }>;
type GetControlClient = (deviceId: string) => ControlClient | null;
type ReadStatus = "idle" | "loading" | "ready" | "error";
// 已有会话保存星标时只知道模型能力，不能据此推断项目是否有静态命令。
const previewSchema = projectLaunchSchema.partial({ has_commands: true });
export type LaunchPreview = ReturnType<typeof previewSchema.parse>;
type Binding = { scope: LaunchScope | null; client: ControlClient | null; selectionSeq: number };

type CatalogData = {
  launch: LaunchPreview | null;
  launchStatus: ReadStatus;
  models: LaunchWireModel[];
  modelSelection?: ProviderSelection;
  modelsStatus: ReadStatus;
  modelsHasMore: boolean;
  commands: LaunchWireCommand[];
  commandsStatus: ReadStatus;
  commandsTruncated: boolean;
};

type Catalog = CatalogData & {
  selectionSeq: number;
  confirmPreview: (preview: LaunchPreview) => void;
  openModels: () => void;
  loadMoreModels: () => void;
  retryModels: () => void;
  openCommands: () => void;
  retryCommands: () => void;
};

const noop = () => {};
const EMPTY_CATALOG: Catalog = {
  selectionSeq: 0, confirmPreview: noop,
  launch: null, launchStatus: "idle",
  models: [], modelsStatus: "idle", modelsHasMore: false,
  commands: [], commandsStatus: "idle", commandsTruncated: false,
  openModels: noop, loadMoreModels: noop, retryModels: noop,
  openCommands: noop, retryCommands: noop,
};

function sameScope(a: LaunchScope | null, b: LaunchScope | null): boolean {
  return a === b || Boolean(a && b && a.deviceId === b.deviceId && a.controlRuntimeId === b.controlRuntimeId && a.projectId === b.projectId && a.pairedAt === b.pairedAt && a.selection === b.selection && a.version === b.version);
}

export function previewKey(device: string, project: string, pairedAt: string) {
  return `${PROJECT_MODEL_PREFIX}${device}:${pairedAt}:${project}`;
}

async function cachedPreview(key: string): Promise<LaunchPreview | null> {
  try {
    const cached = await getPwaDatabase().settings.get(key);
    const value = cached && previewSchema.safeParse(JSON.parse(cached.value)).data;
    return value?.project_default ? value : null;
  } catch { return null; }
}

export async function storePreview(key: string, launch: LaunchPreview | null) {
  const settings = getPwaDatabase().settings;
  if (!launch?.project_default) await settings.delete(key);
  else await settings.put({ key, value: JSON.stringify(launch) });
}

function loadCatalog(
  { projectId, deviceId, pairedAt, selection }: LaunchScope,
  client: ControlClient,
  selectionSeq: number,
  isCurrent: () => boolean,
  publish: (catalog: Catalog) => void,
): void {
  let nextCursor: string | undefined;
  let saved = false;
  let catalog: Catalog = {
    ...EMPTY_CATALOG,
    selectionSeq,
    confirmPreview(launch) {
      if (!isCurrent()) return;
      // 保存回执比本次打开时发出的预览新；忽略尚未返回的旧默认。
      saved = true;
      update({ launch, launchStatus: 'ready' });
    },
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
    const key = !selection && pairedAt ? previewKey(deviceId, projectId, pairedAt) : undefined;
    update({ launchStatus: "loading" });
    if (key) void cachedPreview(key).then((launch) => {
      if (launch && isCurrent() && catalog.launchStatus !== 'ready') update({ launch });
    });
    try {
      const launch = selection ? await client.inspectProjectLaunch(projectId, selection) : await client.inspectProjectLaunch(projectId);
      if (saved || !isCurrent()) return;
      if (JSON.stringify(catalog.launch) === JSON.stringify(launch)) {
        update({ launchStatus: 'ready' });
        return;
      }
      if (key) void storePreview(key, launch).catch(() => {});
      update({ launch, launchStatus: "ready" });
    } catch {
      if (!saved && isCurrent()) update({ launchStatus: "error" });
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
      update({ models, modelSelection: page.provider_selection, modelsStatus: "ready", modelsHasMore: nextCursor !== undefined });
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

/** 只缓存项目默认预览；可选模型、命令和授权始终从当前通道获取。 */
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
    loadCatalog(scope, client, next.selectionSeq, isCurrent, publish);
  });

  return sameScope(scope, snapshot.scope) ? snapshot.catalog : { ...EMPTY_CATALOG, selectionSeq: snapshot.catalog.selectionSeq + 1 };
}
