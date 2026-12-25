import { useLayoutEffect, useRef, useState } from "react";
import { MAX_LAUNCH_COMMANDS, projectLaunchSchema, type LaunchWireCommand, type LaunchWireModel, type ProviderSelection } from "@pi-deck/protocol/control";
import { getPwaDatabase, PROJECT_MODEL_PREFIX } from './db';
import { clearProjectQuota } from './project-quota';
import { ControlResponseError, type ControlClient } from "../control/control-client";

type LaunchScope = Readonly<{ selection?: ProviderSelection; version?: number; pairedAt?: string; deviceId: string;
  controlRuntimeId: string; projectId: string; worktreeId?: string }>;
type GetControlClient = (deviceId: string) => ControlClient | null;
type ReadStatus = "idle" | "loading" | "ready" | "error";
// 已有会话保存星标时只知道模型能力，不能据此推断项目是否有静态命令。
const previewSchema = projectLaunchSchema.partial({ has_commands: true });
const cachedPreviewSchema = previewSchema.pick({ provider_preview: true, project_default: true, provider_selection: true,
  default_model: true, thinking_level: true, has_commands: true });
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

function sameWorkspace(a: LaunchScope | null, b: LaunchScope | null): boolean {
  return a === b || Boolean(a && b && a.deviceId === b.deviceId && a.controlRuntimeId === b.controlRuntimeId
    && a.projectId === b.projectId && a.worktreeId === b.worktreeId && a.pairedAt === b.pairedAt);
}

function sameScope(a: LaunchScope | null, b: LaunchScope | null): boolean {
  return sameWorkspace(a, b) && a?.selection === b?.selection && a?.version === b?.version;
}

export function previewKey(device: string, project: string, pairedAt: string) {
  return `${PROJECT_MODEL_PREFIX}${device}:${pairedAt}:${project}`;
}

async function cachedPreview(key: string): Promise<LaunchPreview | null> {
  try {
    const cached = await getPwaDatabase().settings.get(key);
    const value = cached && cachedPreviewSchema.safeParse(JSON.parse(cached.value)).data;
    return value?.project_default ? value : null;
  } catch { return null; }
}

function cacheablePreview(launch: LaunchPreview | null) {
  if (!launch?.project_default || launch.default_unavailable) return;
  const { project_default, default_model, has_commands } = launch;
  const thinking = launch.thinking_level ?? default_model?.thinking_level;
  const selection = launch.provider_selection;
  if (!default_model || project_default.provider !== default_model.provider || project_default.modelId !== default_model.id
    || project_default.thinkingLevel !== thinking || project_default.groupId !== (selection?.groupId ?? null)) return;
  const channel = selection && default_model.provider === 'pm' ? default_model.channel : undefined;
  return cachedPreviewSchema.safeParse({ provider_preview: selection ? launch.provider_preview : undefined, project_default,
    provider_selection: selection, default_model: { ...default_model, channel }, thinking_level: thinking, has_commands }).data;
}

export async function storePreview(key: string, launch: LaunchPreview | null) {
  const db = getPwaDatabase();
  const preview = cacheablePreview(launch);
  const value = preview ? JSON.stringify(preview) : undefined;
  // 比较与写入放在同一事务，按调用顺序更新同一项目记录，不为 Git 变化重写。
  await db.transaction('rw', db.settings, async () => {
    const previous = await db.settings.get(key);
    if (previous?.value === value) return;
    if (value === undefined) await db.settings.delete(key);
    else await db.settings.put({ key, value });
  });
}

function loadCatalog(
  { projectId, deviceId, pairedAt, selection, worktreeId }: LaunchScope,
  client: ControlClient,
  selectionSeq: number,
  isCurrent: () => boolean,
  publish: (catalog: Catalog) => void,
  workspace?: Pick<LaunchPreview, 'branch'>,
): void {
  const key = pairedAt ? previewKey(deviceId, projectId, pairedAt) : undefined;
  let nextCursor: string | undefined;
  let saved = false;
  let projectInvalid = false;
  let inspectedCommands: boolean | undefined;
  let catalog: Catalog = {
    ...EMPTY_CATALOG,
    selectionSeq,
    confirmPreview(launch) {
      if (!isCurrent() || projectInvalid) return;
      // 保存只确认项目默认；Git 和命令能力仍取本次目录检查。
      saved = true;
      const current = catalog.launch;
      const selected = launch.provider_selection;
      const previous = current?.provider_selection;
      const matchingGroup = selected && previous && selected.groupId === previous.groupId && selected.revision === previous.revision;
      const confirmed = { ...launch, branch: current?.branch, has_commands: current?.has_commands ?? launch.has_commands,
        provider_preview: launch.provider_preview ?? (matchingGroup ? current?.provider_preview : undefined) };
      if (key) void storePreview(key, confirmed).catch(() => {});
      update({ launch: confirmed, launchStatus: 'ready' });
    },
    openModels: () => { if (catalog.modelsStatus === "idle") void readModels(); },
    loadMoreModels: () => { if (nextCursor !== undefined) void readModels(nextCursor); },
    retryModels: () => { if (catalog.modelsStatus === "error") void readModels(nextCursor); },
    openCommands: () => {
      if (catalog.commandsStatus !== "idle" || projectInvalid || !isCurrent()) return;
      // 缓存预览与确认默认配置不代表本次目录为空。
      if (inspectedCommands === false) update({ commandsStatus: "ready" });
      else void readCommands();
    },
    retryCommands: () => { if (catalog.commandsStatus === "error") void readCommands(); },
  };

  function update(patch: Partial<CatalogData>): void {
    // 同步记录 in-flight 状态，避免同一轮渲染前多次点击重复发请求。
    catalog = { ...catalog, ...patch };
    publish(catalog);
  }

  async function inspect(): Promise<void> {
    update({ launchStatus: "loading", launch: workspace?.branch ? workspace : null });
    if (key && !selection) void cachedPreview(key).then((launch) => {
      if (launch && isCurrent() && !projectInvalid && catalog.launchStatus !== 'ready') update({ launch: { ...launch, ...workspace } });
    });
    try {
      const launch = workspace ? { ...await client.inspectProjectLaunch(projectId, selection, worktreeId, true), ...workspace }
        : worktreeId !== undefined ? await client.inspectProjectLaunch(projectId, selection, worktreeId)
        : selection ? await client.inspectProjectLaunch(projectId, selection) : await client.inspectProjectLaunch(projectId);
      if (!isCurrent()) return;
      inspectedCommands = launch.has_commands;
      if (saved) {
        if (catalog.launch) update({ launch: { ...catalog.launch, branch: launch.branch, has_commands: launch.has_commands } });
        return;
      }
      if (key && !selection) void storePreview(key, launch).catch(() => {});
      if (JSON.stringify(catalog.launch) === JSON.stringify(launch)) update({ launchStatus: 'ready' });
      else update({ launch, launchStatus: 'ready' });
    } catch (error) {
      if (saved || !isCurrent()) return;
      projectInvalid = error instanceof ControlResponseError && (error.code === 'unauthorized' || error.code === 'project_unavailable');
      if (projectInvalid) {
        if (key) void storePreview(key, null).catch(() => {});
        if (pairedAt) void clearProjectQuota({ deviceId, pairedAt, projectId }).catch(() => {});
        update({ launch: null, launchStatus: 'error', commands: [], commandsStatus: 'error', commandsTruncated: false });
      } else update({ launchStatus: 'error' });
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
    if (projectInvalid || !isCurrent() || catalog.commandsStatus === "loading") return;
    update({ commandsStatus: "loading" });
    const commands: LaunchWireCommand[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let restarted = false;
    // 命令补全要基于完整快照，续页或换代失败时不发布已取到的部分。
    while (isCurrent() && !projectInvalid) {
      try {
        const page = cursor === undefined ? await client.listProjectCommands(projectId) : await client.listProjectCommands(projectId, cursor);
        if (!isCurrent() || projectInvalid) return;
        const next = page.next_cursor;
        const total = commands.length + page.commands.length;
        const emptyPage = page.commands.length === 0 && (cursor !== undefined || next !== undefined);
        const blockedContinuation = next !== undefined && (seenCursors.has(next) || total >= MAX_LAUNCH_COMMANDS);
        if (emptyPage || blockedContinuation || total > MAX_LAUNCH_COMMANDS) {
          update({ commandsStatus: "error" });
          return;
        }
        commands.push(...page.commands);
        if (next === undefined) {
          update({ commands, commandsTruncated: page.truncated, commandsStatus: "ready" });
          return;
        }
        seenCursors.add(next);
        cursor = next;
      } catch (reason) {
        if (!isCurrent() || projectInvalid) return;
        if (restarted || cursor === undefined || !(reason instanceof ControlResponseError) || reason.code !== "invalid_cursor") {
          update({ commandsStatus: "error" });
          return;
        }
        restarted = true;
        cursor = undefined;
        commands.length = 0;
        seenCursors.clear();
      }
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
    // 同一工作区仅切换分组或更新配置时不重读 Git；未完成的首次检查不能当成已有结果。
    const workspace = client === binding.current.client && sameWorkspace(scope, snapshot.scope)
      && (snapshot.catalog.launchStatus === 'ready' || snapshot.catalog.launch?.branch)
      ? { branch: snapshot.catalog.launch?.branch } : undefined;
    const next = { scope, client, selectionSeq: binding.current.selectionSeq + 1 };
    binding.current = next;
    const publish = (catalog: Catalog) => setSnapshot({ scope, catalog });
    if (!scope || !client) {
      publish({ ...EMPTY_CATALOG, selectionSeq: next.selectionSeq });
      return;
    }
    const isCurrent = () => mounted.current && binding.current === next && getClient.current(scope.deviceId) === client;
    loadCatalog(scope, client, next.selectionSeq, isCurrent, publish, workspace);
  });

  return sameScope(scope, snapshot.scope) ? snapshot.catalog : { ...EMPTY_CATALOG, selectionSeq: snapshot.catalog.selectionSeq + 1 };
}
