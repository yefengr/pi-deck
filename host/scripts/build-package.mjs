// 生成可独立安装的 Host 打包入口：CLI 与 Worker 各输出单文件，协议源码内联，
// 其余裸依赖保持外部导入，交给安装后的 node_modules 解析。
import { chmod, mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'rolldown';

const HOST_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(HOST_ROOT, 'dist');
const PACKED = join(DIST, 'packed');

const ENTRIES = [
  { name: 'cli', input: join(DIST, 'cli', 'main.js'), output: join(PACKED, 'cli', 'main.js'), executable: true },
  { name: 'worker', input: join(DIST, 'worker', 'main.js'), output: join(PACKED, 'worker', 'main.js'), executable: false },
];

/** 内部协议始终内联；其余裸导入（含 SDK 与运行时依赖）保持外部。 */
function isExternal(id, _parentId, isResolved) {
  if (id === '@pi-deck/protocol' || id.startsWith('@pi-deck/protocol/')) return false;
  if (isResolved) return false;
  return !id.startsWith('.') && !isAbsolute(id) && !id.startsWith('file:');
}

async function bundle(entry) {
  await mkdir(dirname(entry.output), { recursive: true });
  await build({
    cwd: HOST_ROOT,
    input: entry.input,
    platform: 'node',
    external: isExternal,
    output: {
      file: entry.output,
      format: 'esm',
      codeSplitting: false,
      sourcemap: false,
    },
  });
  const source = await readFile(entry.output, 'utf8');
  if (entry.name === 'cli' && !source.startsWith('#!/usr/bin/env node\n')) {
    throw new Error('packed CLI must keep the node shebang');
  }
  if (entry.executable) await chmod(entry.output, 0o755);
}

await rm(PACKED, { recursive: true, force: true });
for (const entry of ENTRIES) await bundle(entry);
