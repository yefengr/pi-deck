import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import {
  CONTROL_VERSION, MAX_LAUNCH_COMMANDS, controlResponseFitsRelayFrame,
  type ControlRequest, type ControlResponse, type LaunchWireCommand, type LaunchWireModel, type ProjectModelChoice,
} from '@pi-deck/protocol/control';
import type { LaunchCatalog } from '../launch-inspect-ipc.js';
import { ProjectLaunchBindings, type ProjectLaunchBinding } from './project-launch-bindings.js';
import { readLaunchBranch, type LaunchBranchContext } from './project-launch-branch.js';
import type { LaunchDirectory } from './project-launch-files.js';
import { inspectInWorker } from './project-launch-child.js';
import { inspectPreviewRoute, inspectRoute } from './project-model.js';
import { DeckError } from './store.js';
import { resolveWorkerEntry } from './supervisor-process.js';

const CACHE_TTL_MS = 30_000;
const CURSOR = /^([a-f0-9]{64}):([1-9][0-9]*)$/;

type LaunchRequest = Extract<ControlRequest, {
  type: 'inspect_project_launch' | 'list_project_models' | 'list_project_commands';
}>;

type Snapshot = { key:string; binding: ProjectLaunchBinding; catalog: LaunchCatalog; revision: string; expiresAt: number };
type Collection = { key:string; binding: ProjectLaunchBinding; abort: AbortController; promise: Promise<Snapshot> };
export type ProjectLaunchOptions = {
  bindings: ProjectLaunchBindings;
  agentDir: string;
  env: Readonly<NodeJS.ProcessEnv>;
  available?: (projectId: string) => boolean;
  ttlMs?: number;
  now?: () => number;
  workerEntry?: string | URL;
  timeoutMs?: number;
  loadCatalog?: (project: LaunchDirectory) => Promise<LaunchCatalog>;
};

/** 三个只读请求共享子进程快照；缓存和 inflight 均绑定授权代次。 */
export class ProjectLaunchInspector {
  private readonly cache = new Map<string, Snapshot>();
  private readonly inflight = new Map<string, Collection>();
  private readonly collections = new Set<Collection>();
  private readonly env: Readonly<NodeJS.ProcessEnv>;
  private readonly workerEntry: string;
  private readonly agentDir: string;
  private readonly now: () => number;
  private rejectedModels = 0;
  private readonly unsubscribe: () => void;
  private closed = false;

  get diagnostics(): Readonly<{ rejectedModels: number; cacheEntries: number; inflightEntries: number }> {
    return { rejectedModels: this.rejectedModels, cacheEntries: this.cache.size, inflightEntries: this.inflight.size };
  }

  constructor(private readonly options: ProjectLaunchOptions) {
    this.env = Object.freeze({ ...options.env });
    this.workerEntry = resolveWorkerEntry(options.workerEntry);
    this.agentDir = resolve(options.agentDir);
    this.now = options.now ?? Date.now;
    this.unsubscribe = options.bindings.onChange((projectId) => {
      this.cache.delete(projectId);
      this.inflight.get(projectId)?.abort.abort(new DeckError('project_unavailable'));
      this.inflight.delete(projectId);
    });
  }

  invalidate() {
    this.cache.clear();
    for (const item of this.collections) item.abort.abort(new DeckError('stale'));
    this.inflight.clear();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.unsubscribe();
    this.cache.clear();
    this.inflight.clear();
    const closing = [...this.collections];
    for (const entry of closing) entry.abort.abort(new DeckError('shutting_down'));
    await Promise.allSettled(closing.map(({ promise }) => promise));
  }

  async validateDefault(projectId: string, choice: ProjectModelChoice, revision: string) {
    const selection = choice.groupId ? { groupId: choice.groupId, revision } : undefined;
    const { catalog, binding } = await this.snapshot(projectId, selection, true);
    const model = catalog.models.find((m) => m.provider === choice.provider && m.id === choice.modelId);
    if (!model?.available_thinking_levels.includes(choice.thinkingLevel)) throw new DeckError('missing_credentials');
    const actual = await inspectRoute(this.agentDir, choice);
    this.check(projectId, binding);
    if (!actual.route || revision !== actual.revision) throw new DeckError('stale');
    return { choice, route: actual.route };
  }

  async execute(request: LaunchRequest, context: LaunchBranchContext = {}): Promise<ControlResponse> {
    if (request.type !== 'inspect_project_launch' || request.skip_branch) return this.executeFromCatalog(request);
    const { project_id: projectId, worktree_id: worktreeId } = request;
    const { binding, directory } = this.options.bindings.require(projectId);
    directory.close();
    const check = () => this.check(projectId, binding);
    check();
    const cancel = new AbortController();
    try {
      const [response, branch] = await Promise.all([
        this.executeFromCatalog(request),
        readLaunchBranch(binding.canonicalPath, this.env, worktreeId, context, cancel.signal, check),
      ]);
      check();
      if (branch && response.status === 'ok' && response.type === 'inspect_project_launch_result') response.result.branch = branch;
      return response;
    } finally { cancel.abort(); }
  }

  private async executeFromCatalog(request: LaunchRequest): Promise<ControlResponse> {
    const projectId = request.project_id;
    const manual = 'provider_selection' in request ? request.provider_selection : undefined;
    const saved = request.type === 'list_project_commands' || manual ? undefined : this.options.bindings.modelDefault(projectId);
    let selected = manual;
    let sameRoute = true;
    if (saved) {
      const { binding, directory } = this.options.bindings.require(projectId);
      directory.close();
      this.check(projectId, binding);
      const actual = await inspectPreviewRoute(this.agentDir, saved.choice);
      this.check(projectId, binding);
      selected = actual.selection;
      sameRoute = actual.route === saved.route;
    }
    const snapshot = await this.snapshot(projectId, selected);
    this.check(request.project_id, snapshot.binding);
    const common = { control_version: CONTROL_VERSION, in_reply_to: request.request_id,
      target_channel_id: request.channel_id, status: 'ok' as const };
    switch (request.type) {
      case 'inspect_project_launch': {
        const { default_model, thinking_level, commands, provider_selection, provider_preview } = snapshot.catalog;
        const provider = provider_selection ? { provider_selection, ...(provider_preview ? { provider_preview } : {}) } : {};
        if (saved) {
          const choice = saved.choice;
          const model = snapshot.catalog.models.find((m) => m.provider === choice.provider && m.id === choice.modelId);
          const valid = sameRoute && model?.available_thinking_levels.includes(choice.thinkingLevel);
          return { ...common, type: 'inspect_project_launch_result', result: {
            // 已保存的组消失时，不要把活动组的名称或额度选择套到该默认上。
            project_default: choice, ...(provider_selection?.groupId === choice.groupId ? provider : {}),
            has_commands: commands.length > 0,
            ...(valid ? { default_model: model, thinking_level: choice.thinkingLevel } : { default_unavailable: true }),
          } };
        }
        return { ...common, type: 'inspect_project_launch_result', result: {
          ...provider, ...(default_model ? { default_model } : {}),
          ...(thinking_level ? { thinking_level } : {}), has_commands: commands.length > 0,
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
    const result: { items: LaunchWireModel[]; next_cursor?: string; provider_selection?: LaunchCatalog['provider_selection'] } = {
      items: [], ...(snapshot.catalog.provider_selection ? { provider_selection: snapshot.catalog.provider_selection } : {}),
    };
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
    if (this.closed) throw new DeckError('shutting_down');
    if (this.options.available && !this.options.available(projectId)) throw new DeckError('project_unavailable');
    this.options.bindings.check(projectId, binding);
  }

  private async snapshot(projectId: string, selection?: import('@pi-deck/protocol/control').ProviderSelection, fresh = false): Promise<Snapshot> {
    if (this.closed) throw new DeckError('shutting_down');
    for (const [id, snapshot] of this.cache) if (snapshot.expiresAt <= this.now()) this.cache.delete(id);
    const { binding, directory } = this.options.bindings.require(projectId);
    directory.close();
    this.check(projectId, binding);
    const key=JSON.stringify(selection??null);
    const cached = this.cache.get(projectId);
    if (!fresh && cached?.binding === binding && cached.key===key && cached.expiresAt > this.now()) {
      this.check(projectId, binding);
      return cached;
    }
    const pending = this.inflight.get(projectId);
    if (!fresh && pending?.binding === binding && pending.key===key) {
      const snapshot = await pending.promise;
      this.check(projectId, binding);
      return snapshot;
    }
    const abort = new AbortController();
    const promise = this.collect(projectId, binding, abort.signal,key,selection);
    const entry = { binding, promise, abort,key };
    this.inflight.set(projectId, entry);
    this.collections.add(entry);
    try {
      const snapshot = await promise;
      this.check(projectId, binding);
      return snapshot;
    } finally {
      if (this.inflight.get(projectId) === entry) this.inflight.delete(projectId);
      this.collections.delete(entry);
    }
  }

  private async collect(projectId: string, binding: ProjectLaunchBinding, signal: AbortSignal,key:string,providerSelection?: import('@pi-deck/protocol/control').ProviderSelection): Promise<Snapshot> {
    const { directory } = this.options.bindings.require(projectId, binding);
    try {
      const loaded = await (this.options.loadCatalog?.(directory) ?? inspectInWorker({
        providerSelection, entry: this.workerEntry, agentDir: this.agentDir, binding, env: this.env, signal, timeoutMs: this.options.timeoutMs,
      }));
      signal.throwIfAborted();
      directory.check();
      this.check(projectId, binding);
      const catalog = structuredClone(loaded);
      const revision = createHash('sha256').update(JSON.stringify([projectId,key, binding.canonicalPath, binding.dev, binding.ino, catalog.models])).digest('hex');
      const snapshot = { key,binding, catalog, revision, expiresAt: this.now() + (this.options.ttlMs ?? CACHE_TTL_MS) };
      this.cache.set(projectId, snapshot);
      return snapshot;
    } finally { directory.close(); }
  }

}
