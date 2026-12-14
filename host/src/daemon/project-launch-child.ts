import { LAUNCH_INSPECT_ARG, launchCatalogSchema, type LaunchCatalog, type LaunchInspectRequest } from '../launch-inspect-ipc.js';
import type { ProjectLaunchBinding } from './project-launch-bindings.js';
import { DeckError } from './store.js';
import { deferred, spawnWorker, terminateWorker, withTimeout } from './supervisor-process.js';

const INSPECT_TIMEOUT_MS = 15_000;

export async function inspectInWorker(options: {
  providerSelection?: import('@pi-deck/protocol/control').ProviderSelection; entry: string; agentDir: string; binding: ProjectLaunchBinding;
  env: Readonly<NodeJS.ProcessEnv>; signal: AbortSignal; timeoutMs?: number;
}): Promise<LaunchCatalog> {
  const { entry, agentDir, signal, binding: { canonicalPath: cwd, dev, ino } } = options;
  signal.throwIfAborted();
  const env = { ...options.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', JITI_FS_CACHE: '0' };
  const child = spawnWorker(entry, cwd, env, [LAUNCH_INSPECT_ARG]);
  const result = deferred<LaunchCatalog>();
  const fail = () => result.reject(new DeckError('runtime_error'));
  const abort = () => result.reject(signal.reason);
  let catalog: LaunchCatalog | undefined;
  child.on('error', fail);
  child.on('message', (raw: unknown) => {
    const parsed = launchCatalogSchema.safeParse(raw);
    if (!parsed.success || catalog) return fail();
    catalog = parsed.data;
  });
  child.once('exit', (code) => { if (code === 0 && catalog) result.resolve(catalog); else fail(); });
  signal.addEventListener('abort', abort, { once: true });
  try {
    const request: LaunchInspectRequest = { type: 'launch_inspect', providerSelection:options.providerSelection, cwd, agentDir, dev, ino };
    child.send(request, (error) => { if (error) fail(); });
    return await withTimeout(result.promise, options.timeoutMs ?? INSPECT_TIMEOUT_MS);
  } catch (error) {
    if (child.pid !== undefined) {
      await terminateWorker({ child, pid: child.pid, timeoutMs: 0, isDisposed: () => false });
    }
    throw error instanceof DeckError ? error : new DeckError('runtime_error');
  } finally { signal.removeEventListener('abort', abort); }
}
