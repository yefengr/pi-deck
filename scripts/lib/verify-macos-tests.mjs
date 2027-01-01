import { spawn } from 'node:child_process';
import { once } from 'node:events';

const pwa = (script, env) => ({ command: 'pnpm', args: ['--filter', 'pwa', script], env });
export const macLanes = {
  app: [pwa('test:component:workspace:app')],
  layout: [pwa('test:component:workspace:layout')],
  remaining: [
    pwa('test:component:workspace:remaining'),
    pwa('test:component:production'),
    pwa('test:e2e:preview', { PLAYWRIGHT_E2E_PREBUILT: '1' }),
  ],
  core: [
    // 与三个独立的浏览器实例共享本机 CPU，不让 Node 单测占满所有核心。
    pwa('test:unit', { VITEST_MAX_WORKERS: '2' }),
    pwa('test:scripts'),
    { command: 'node', args: ['--test', 'scripts/test/*.test.mjs'] },
    pwa('test:e2e:host'),
  ],
};

// 每个命令独占进程组，中断时连同 pnpm 启动的测试进程一起通知。
const groups = new Set();
let interrupted = false;
if (import.meta.main) for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    interrupted = true;
    process.exitCode = 1;
    for (const pid of groups) {
      try {
        process.kill(-pid, signal);
      } catch (error) {
        if (error.code !== 'ESRCH') console.error(error);
      }
    }
  });
}

async function runStep(lane, { command, args, env }) {
  const child = spawn(command, args, {
    stdio: 'inherit',
    detached: true,
    env: { ...process.env, PI_AIR_VITEST_LANE: lane, ...env },
  });
  groups.add(child.pid);
  try {
    const [code, signal] = await once(child, 'close');
    if (code !== 0) throw new Error(`退出状态：${signal ?? code}`);
  } finally {
    groups.delete(child.pid);
  }
}

async function runLane(lane, steps) {
  const start = performance.now();
  const elapsed = () => `耗时 ${((performance.now() - start) / 1000).toFixed(1)} 秒`;
  for (const step of steps) {
    if (interrupted) return;
    const label = `[macOS:${lane}] ${step.command} ${step.args.join(' ')}`;
    console.log(label);
    try {
      await runStep(lane, step);
    } catch (error) {
      console.error(`${label} 失败：${error.message}，${elapsed()}`);
      process.exitCode = 1;
      return;
    }
  }
  if (!interrupted) console.log(`[macOS:${lane}] 通过，${elapsed()}`);
}

// 失败只停止本组；其余组仍须收完退出状态，不能提前返回给打包步骤。
if (import.meta.main) await Promise.all(Object.entries(macLanes).map(([lane, steps]) => runLane(lane, steps)));
