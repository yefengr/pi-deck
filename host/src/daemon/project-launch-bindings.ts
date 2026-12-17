import { PersistentIdentities, samePersistentIdentity } from './filesystem-identity.js';
import { LaunchDirectory } from './project-launch-files.js';
import { DeckError, type Project, type Store } from './store.js';
import { readDirectoryIdentity } from './supervisor-paths.js';

export type ProjectLaunchBinding = Readonly<{
  projectId: string;
  canonicalPath: string;
  dev: string;
  ino: string;
  generation: symbol;
  registration: string;
}>;

function registration(project: Project): string {
  return JSON.stringify([project.cwd, project.dev, project.ino, project.persistentIdentity]);
}

/** 挂载探测仅在启动/本机授权变更时执行；请求只核对本次启动已确认的 dev:ino。 */
export class ProjectLaunchBindings {
  private readonly bindings = new Map<string, ProjectLaunchBinding>();
  private readonly unsubscribe: () => void;
  private readonly listeners = new Set<(projectId: string) => void>();

  constructor(private readonly store: Store, private readonly identities = new PersistentIdentities()) {
    const startupIdentities = identities.withVolumeCache();
    for (const project of store.state.projects) this.confirm(project.project_id, startupIdentities);
    this.unsubscribe = store.onProjectsChanged((previous, current) => {
      for (const project of previous) {
        if (!current.some((candidate) => candidate.project_id === project.project_id)) {
          this.bindings.delete(project.project_id);
          this.notify(project.project_id);
        }
      }
      for (const project of current) {
        const prior = previous.find((candidate) => candidate.project_id === project.project_id);
        if (!prior || registration(prior) !== registration(project)) this.confirm(project.project_id);
      }
    });
  }

  modelDefault(projectId: string) {
    return this.store.state.projects.find((item) => item.project_id === projectId)?.modelDefault;
  }

  onChange(listener: (projectId: string) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private notify(projectId: string): void {
    for (const listener of this.listeners) listener(projectId);
  }

  /** Store 通知已完成确认时不再探测；重复 add 可补上此前未确认的登记。 */
  ensure(projectId: string): void {
    try {
      const { directory } = this.require(projectId);
      directory.close();
    } catch { this.confirm(projectId); }
  }

  confirm(projectId: string, identities = this.identities): void {
    // 必须先撤销旧代次，失败或并发中的旧扫描均不能复用原授权。
    this.bindings.delete(projectId);
    this.notify(projectId);
    const project = this.store.state.projects.find((item) => item.project_id === projectId);
    if (!project) return;
    try {
      const current = readDirectoryIdentity(project.cwd, 'project_unavailable');
      if (current.path !== project.cwd || current.ino !== project.ino ||
          (!project.persistentIdentity && current.dev !== project.dev)) return;
      // 与 SlotJournal 保持一致：旧登记在 raw dev:ino 相同时可读；只有已有持久身份才允许跨启动 dev 漂移。
      const persistent = identities.read(current.path, `${current.dev}:${current.ino}`, 'directory', 'project_unavailable');
      if (project.persistentIdentity && !samePersistentIdentity(project.persistentIdentity, persistent)) return;
      const root = LaunchDirectory.open(current.path);
      try {
        if (root.path !== current.path || root.identity.dev !== current.dev || root.identity.ino !== current.ino) return;
        this.bindings.set(projectId, Object.freeze({
          projectId, canonicalPath: current.path, dev: current.dev, ino: current.ino,
          generation: Symbol(projectId), registration: registration(project),
        }));
      } finally { root.close(); }
    } catch { /* 未确认项目留在登记列表内，但冷路径一律拒绝。 */ }
  }

  require(projectId: string, expected?: ProjectLaunchBinding): { binding: ProjectLaunchBinding; directory: LaunchDirectory } {
    const project = this.store.state.projects.find((item) => item.project_id === projectId);
    const binding = this.bindings.get(projectId);
    if (!project || !binding || (expected && expected !== binding) || registration(project) !== binding.registration) {
      throw new DeckError('project_unavailable');
    }
    const directory = LaunchDirectory.open(binding.canonicalPath);
    if (directory.path !== binding.canonicalPath || directory.identity.dev !== binding.dev || directory.identity.ino !== binding.ino) {
      directory.close();
      throw new DeckError('project_unavailable');
    }
    return { binding, directory };
  }

  check(projectId: string, expected: ProjectLaunchBinding): void {
    const { directory } = this.require(projectId, expected);
    directory.close();
  }

  close(): void {
    this.unsubscribe();
    for (const projectId of this.bindings.keys()) this.notify(projectId);
    this.bindings.clear();
    this.listeners.clear();
  }
}
