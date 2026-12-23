import { projectLaunchSchema } from '@pi-deck/protocol/control';
import { readStatusBranch } from '../status-branch.js';
import { gitEnvironment } from './worktree-git-runner.js';

const BRANCH_BUDGET_MS = 300;
export type LaunchBranchContext = {
  signal?: AbortSignal;
  worktreeBranch?: (id: string, signal: AbortSignal, checkProject: () => void) => Promise<string>;
};

export async function readLaunchBranch(cwd: string, env: NodeJS.ProcessEnv, worktreeId: string | undefined,
  context: LaunchBranchContext, cancel: AbortSignal, checkProject: () => void): Promise<string | undefined> {
  const deadline = AbortSignal.timeout(BRANCH_BUDGET_MS);
  const signal = AbortSignal.any([deadline, cancel, ...(context.signal ? [context.signal] : [])]);
  if (signal.aborted) return;
  let stop!: () => void;
  const cancelled = new Promise<undefined>((resolve) => {
    stop = () => resolve(undefined);
    signal.addEventListener('abort', stop, { once: true });
  });
  try {
    const lookup = worktreeId === undefined
      ? readStatusBranch(cwd, { timeout: BRANCH_BUDGET_MS, signal, env: gitEnvironment(env), killSignal: 'SIGKILL' })
      : context.worktreeBranch?.(worktreeId, signal, checkProject);
    const branch = await Promise.race([lookup, cancelled]);
    return signal.aborted ? undefined : projectLaunchSchema.shape.branch.safeParse(branch).data;
  } catch { return undefined; }
  finally { signal.removeEventListener('abort', stop); }
}
