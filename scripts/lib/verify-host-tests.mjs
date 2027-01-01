import { spawnSync } from 'node:child_process';
import { availableParallelism } from 'node:os';

// 工作树用例会同时启动来源和目标 Worker。Node 默认按可用核数减一并发，
// 在 Apple 芯片 Mac 上过多文件同时启动会挤占工具回执的 12 秒等待窗口。
const MAX_HOST_FILES = 6;
export function hostTestFlags(platform = process.platform, arch = process.arch, cores = availableParallelism()) {
  if (platform !== 'darwin' || arch !== 'arm64' || cores - 1 <= MAX_HOST_FILES) return [];
  return [`--test-concurrency=${MAX_HOST_FILES}`];
}

if (import.meta.main) {
  const result = spawnSync(process.execPath, ['--test', ...hostTestFlags(), ...process.argv.slice(2)], { stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
