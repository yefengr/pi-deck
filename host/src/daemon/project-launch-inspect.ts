import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  CONTROL_VERSION, MAX_LAUNCH_COMMANDS, controlResponseFitsRelayFrame,
  type ControlRequest, type ControlResponse, type LaunchWireCommand, type LaunchWireModel,
} from '@pi-deck/protocol/control';
import type { ThinkingLevel } from '@pi-deck/protocol/session';
import { ProjectLaunchBindings, type ProjectLaunchBinding } from './project-launch-bindings.js';
import { scanLaunchCommands } from './project-launch-commands.js';
import { LaunchDirectory } from './project-launch-files.js';
import { loadLaunchModels } from './project-launch-models.js';
import { DeckError } from './store.js';

const CACHE_TTL_MS = 30_000;
const JSON_LIMIT = 2 * 1024 * 1024;
const CURSOR = /^([a-f0-9]{64}):([1-9][0-9]*)$/;

type LaunchRequest = Extract<ControlRequest, {
  type: 'inspect_project_launch' | 'list_project_models' | 'list_project_commands';
}>;

export type LaunchCatalog = {
  models: LaunchWireModel[];
  default_model?: LaunchWireModel;
  thinking_level?: ThinkingLevel;
  commands: LaunchWireCommand[];
  truncated: boolean;
};

type Snapshot = { binding: ProjectLaunchBinding; catalog: LaunchCatalog; revision: string; expiresAt: number };
export type ProjectLaunchOptions = {
  bindings: ProjectLaunchBindings;
  agentDir: string;
  env: Readonly<NodeJS.ProcessEnv>;
  available?: (projectId: string) => boolean;
  ttlMs?: number;
  now?: () => number;
  loadCatalog?: (project: LaunchDirectory) => Promise<LaunchCatalog>;
};

function optionalRoot(path: string): LaunchDirectory | undefined {
  try { lstatSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new DeckError('project_unavailable');
  }
  return LaunchDirectory.open(path);
}

function hasExtensions(directory: LaunchDirectory | undefined): boolean {
  const extensions = directory?.directory('extensions');
  if (!extensions) return false;
  try { return extensions.entries(1).names.length > 0; } finally { extensions.close(); }
}

function json(directory: LaunchDirectory | undefined, name: string, privateFile = false): unknown {
  const value = directory?.read(name, JSON_LIMIT, privateFile);
  if (value === undefined) return undefined;
  try { return JSON.parse(value); } catch { throw new DeckError('runtime_error'); }
}

/** 三个只读请求共享一条内存冷路径；缓存和 inflight 均绑定授权代次。 */
export class ProjectLaunchInspector {
  private readonly cache = new Map<string, Snapshot>();
  private readonly inflight = new Map<string, { binding: ProjectLaunchBinding; promise: Promise<Snapshot> }>();
  private readonly env: Readonly<NodeJS.ProcessEnv>;
  private readonly now: () => number;
  private rejectedModels = 0;
  private readonly unsubscribe: () => void;

  get diagnostics(): Readonly<{ rejectedModels: number; cacheEntries: number; inflightEntries: number }> {
    return { rejectedModels: this.rejectedModels, cacheEntries: this.cache.size, inflightEntries: this.inflight.size };
  }

  constructor(private readonly options: ProjectLaunchOptions) {
    this.env = Object.freeze({ ...options.env });
    this.now = options.now ?? Date.now;
    this.unsubscribe = options.bindings.onChange((projectId) => {
      this.cache.delete(projectId);
      this.inflight.delete(projectId);
    });
  }

  close(): void {
    this.unsubscribe();
    this.cache.clear();
    this.inflight.clear();
  }

  async execute(request: LaunchRequest): Promise<ControlResponse> {
    const snapshot = await this.snapshot(request.project_id);
    this.check(request.project_id, snapshot.binding);
    const common = { control_version: CONTROL_VERSION, in_reply_to: request.request_id,
      target_channel_id: request.channel_id, status: 'ok' as const };
    switch (request.type) {
      case 'inspect_project_launch': {
        const { default_model, thinking_level, commands } = snapshot.catalog;
        return { ...common, type: 'inspect_project_launch_result', result: {
          ...(default_model ? { default_model } : {}), ...(thinking_level ? { thinking_level } : {}), has_commands: commands.length > 0,
        } };
      }
      case 'list_project_models': return this.modelsPage(request, snapshot, common);
      case 'list_project_commands': {
        // false 比 true 多一个字节，先按更大的成功帧测量。
        const result = { commands: [] as LaunchWireCommand[], truncated: false };
        const response = { ...common, type: 'list_project_commands_result' as const, result };
        for (const command of snapshot.catalog.commands) {
          if (result.commands.length >= MAX_LAUNCH_COMMANDS) break;
          result.commands.push(command);
          if (!controlResponseFitsRelayFrame(response)) { result.commands.pop(); break; }
        }
        result.truncated = snapshot.catalog.truncated || result.commands.length < snapshot.catalog.commands.length;
        return response;
      }
    }
  }

  private modelsPage(request: Extract<LaunchRequest, { type: 'list_project_models' }>, snapshot: Snapshot,
    common: { control_version: 1; in_reply_to: string; target_channel_id: string; status: 'ok' }): ControlResponse {
    let from = 0;
    if (request.cursor !== undefined) {
      const match = CURSOR.exec(request.cursor);
      if (!match || match[1] !== snapshot.revision) throw new DeckError('invalid_cursor');
      from = Number(match[2]);
      if (!Number.isSafeInteger(from) || from >= snapshot.catalog.models.length) throw new DeckError('invalid_cursor');
    }
    const result: { items: LaunchWireModel[]; next_cursor?: string } = { items: [] };
    const response = { ...common, type: 'list_project_models_result' as const, result };
    for (let index = from; index < snapshot.catalog.models.length; index++) {
      const model = snapshot.catalog.models[index]!;
      result.items.push(model);
      // 最后一项前始终带真实 next_cursor 测量，包含信封、转义、UTF-8 与 Base64。
      result.next_cursor = `${snapshot.revision}:${index + 1}`;
      if (!controlResponseFitsRelayFrame(response)) {
        result.items.pop();
        if (!result.items.length) {
          // 不剪短身份，也不反复返回同一游标；只记内存计数，冷路径不向日志文件写盘。
          this.rejectedModels++;
          continue;
        }
        result.next_cursor = `${snapshot.revision}:${index}`;
        return response;
      }
      if (index + 1 === snapshot.catalog.models.length) delete result.next_cursor;
    }
    delete result.next_cursor;
    return response;
  }

  private check(projectId: string, binding: ProjectLaunchBinding): void {
    if (this.options.available && !this.options.available(projectId)) throw new DeckError('project_unavailable');
    this.options.bindings.check(projectId, binding);
  }

  private async snapshot(projectId: string): Promise<Snapshot> {
    for (const [id, snapshot] of this.cache) if (snapshot.expiresAt <= this.now()) this.cache.delete(id);
    const { binding, directory } = this.options.bindings.require(projectId);
    directory.close();
    this.check(projectId, binding);
    const cached = this.cache.get(projectId);
    if (cached?.binding === binding && cached.expiresAt > this.now()) {
      this.check(projectId, binding);
      return cached;
    }
    const pending = this.inflight.get(projectId);
    if (pending?.binding === binding) {
      const snapshot = await pending.promise;
      this.check(projectId, binding);
      return snapshot;
    }
    const promise = this.collect(projectId, binding);
    const entry = { binding, promise };
    this.inflight.set(projectId, entry);
    try {
      const snapshot = await promise;
      this.check(projectId, binding);
      return snapshot;
    } finally {
      if (this.inflight.get(projectId) === entry) this.inflight.delete(projectId);
    }
  }

  private async collect(projectId: string, binding: ProjectLaunchBinding): Promise<Snapshot> {
    const { directory } = this.options.bindings.require(projectId, binding);
    try {
      const loaded = await (this.options.loadCatalog?.(directory) ?? this.load(directory));
      directory.check();
      this.check(projectId, binding);
      const catalog = structuredClone(loaded);
      const revision = createHash('sha256').update(JSON.stringify([projectId, binding.canonicalPath, binding.dev, binding.ino, catalog.models])).digest('hex');
      const snapshot = { binding, catalog, revision, expiresAt: this.now() + (this.options.ttlMs ?? CACHE_TTL_MS) };
      this.cache.set(projectId, snapshot);
      return snapshot;
    } finally { directory.close(); }
  }

  private async load(project: LaunchDirectory): Promise<LaunchCatalog> {
    const agent = optionalRoot(resolve(this.options.agentDir));
    const home = this.env.HOME ? optionalRoot(resolve(this.env.HOME)) : undefined;
    let projectConfig: LaunchDirectory | undefined;
    try {
      projectConfig = project.directory('.pi');
      const models = await loadLaunchModels({
        globalSettings: json(agent, 'settings.json'), projectSettings: json(projectConfig, 'settings.json'),
        auth: json(agent, 'auth.json', true), models: json(agent, 'models.json'), env: this.env,
        unsafeProviderRegistration: hasExtensions(agent) || hasExtensions(projectConfig),
      });
      const commands = scanLaunchCommands({ project, agent, home, settings: models.settings });
      agent?.check();
      home?.check();
      projectConfig?.check();
      const { settings: _settings, ...catalog } = models;
      return { ...catalog, ...commands };
    } finally { projectConfig?.close(); home?.close(); agent?.close(); }
  }
}
