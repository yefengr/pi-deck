import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { isStrictlyWithin, type CommandResult, type CommandRunner } from '@yefengr/pi-worktree/core';
import { DeckError } from './store-types.js';

const GIT_TIMEOUT_MS = 30_000;
const MAX_GIT_BYTES = 4 * 1024 * 1024;

export function gitEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { PATH: env.PATH, HOME: env.HOME, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
}

type GitGuards = { signal?: AbortSignal; beforeWrite: (branch: boolean) => void; checkMarker: (dir: string) => void };

export function gitRunner(cwd: string, env: NodeJS.ProcessEnv, guards?: GitGuards, readSignal?: AbortSignal): CommandRunner {
  let writing = false;
  return {
    async run(command, args, options) {
      if (command !== 'git') throw new DeckError('worktree_unsafe');
      const write = args[0] === '-C' && ((args[2] === 'worktree' && ['add', 'remove'].includes(args[3])) || args[2] === 'branch');
      if (write) {
        if (!guards || guards.signal?.aborted) throw new DeckError('worktree_unavailable');
        guards.beforeWrite(args[2] === 'branch');
        writing = true;
      }
      const signal = options?.signal ?? (writing ? undefined : guards?.signal ?? readSignal);
      if (signal?.aborted) throw new DeckError('worktree_unavailable');
      if (args[2] === 'hash-object' && !isStrictlyWithin(args[1], realpathSync.native(args[4]))) throw new DeckError('worktree_unsafe');
      const result = await new Promise<CommandResult>((resolve, reject) => {
        const child = execFile(command, args, {
          cwd: options?.cwd ?? cwd, env: gitEnvironment(env), encoding: 'utf8',
          timeout: options?.timeout ?? GIT_TIMEOUT_MS, killSignal: 'SIGKILL',
          // 已发出的写命令必须收尾并交由核心复核；撤销后不允许再发起下一步写操作。
          maxBuffer: MAX_GIT_BYTES, signal,
        }, (error, stdout, stderr) => {
          if (error && typeof error.code !== 'number') return reject(new DeckError('worktree_unavailable'));
          resolve({ stdout, stderr, code: Number(error?.code ?? 0), killed: error?.killed ?? false });
        });
        child.stdin?.end();
      });
      // 核心随后会按 Git 返回的路径直接读写标记。不可跟随被替换的 .git 到其他仓库。
      if (result.code === 0 && args[2] === 'rev-parse' && args[3] === '--absolute-git-dir') {
        guards?.checkMarker(result.stdout.trim());
      }
      return result;
    },
  };
}
