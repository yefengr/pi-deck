import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { SESSION_STATUS_BRANCH_CHARS } from '@pi-deck/protocol/session';

const execFileAsync = promisify(execFile);
const STATUS_GIT_TIMEOUT_MS = 1_000;

export function formatStatusBranch(branch: string): string {
  return branch === 'HEAD' ? 'detached' : branch.slice(0, SESSION_STATUS_BRANCH_CHARS);
}

export async function readStatusBranch(cwd: string, options: {
  timeout?: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv; killSignal?: NodeJS.Signals;
} = {}): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'],
      { encoding: 'utf8', timeout: STATUS_GIT_TIMEOUT_MS, ...options });
    const branch = stdout.trim();
    return branch ? formatStatusBranch(branch) : null;
  } catch { return null; }
}
