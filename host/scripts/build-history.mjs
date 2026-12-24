// 单独交付离线维护工具；不进入 Host npm 包，也不读取打包机器的登记或部署配置。
import { createHash } from 'node:crypto';
import { isBuiltin } from 'node:module';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'rolldown';

export async function buildHistory(file) {
  const { output } = await build({
    input: fileURLToPath(new URL('../../scripts/maintain-history.mjs', import.meta.url)),
    platform: 'node',
    output: { file, format: 'esm', codeSplitting: false },
  });
  if (output.length !== 1 || output[0].type !== 'chunk' || output[0].dynamicImports.length ||
      !output[0].imports.every(isBuiltin)) throw new Error('历史维护工具必须是仅依赖 Node 内置模块的单文件');
}

if (import.meta.main) {
  const file = fileURLToPath(new URL('../dist/maintain-history.mjs', import.meta.url));
  await buildHistory(file);
  console.log(`host/dist/maintain-history.mjs  SHA-256: ${createHash('sha256').update(await readFile(file)).digest('hex')}`);
}
