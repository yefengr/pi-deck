// 仅供开发期在 Mac 的 GUI 登录会话里做隔离验收；不给真实用户安装或分配构建号。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildMacCore, wrapMacCore } from '../lib/channel-mac-bundle.mjs';

const [arch, file, archives, ...extra] = process.argv.slice(2);
assert.ok(process.platform === 'darwin' && ['arm64', 'x64'].includes(arch) && file && !extra.length,
  'Usage: node scripts/test/channel-mac-smoke.mjs arm64|x64 <official-node.tar.xz> [local-search-fixtures]');
const dir = mkdtempSync(join(realpathSync('/tmp'), 'air-bundle-'));
try {
  const build = 37;
  const source = join(dir, 'core.zip');
  const expected = await buildMacCore({ build, arch, runtime: resolve(file), output: source });
  const channel = arch === 'arm64' ? 'preview' : 'stable';
  const output = join(dir, `${channel}.zip`);
  const inputs = { source, expected, build, arch };
  const versions = { preview: '1.0.0-rc.10', stable: '1.0.0' };
  const alternate = channel === 'preview' ? 'stable' : 'preview';
  const entry = wrapMacCore({ ...inputs, channel, version: versions[channel], output });
  const other = wrapMacCore({ ...inputs, channel: alternate, version: versions[alternate], output: join(dir, 'other.zip') });
  assert.notEqual(entry.sha256, other.sha256);
  console.log(`darwin-${arch} core=${expected.bytes} ${channel}=${entry.bytes} bytes`);
  execFileSync(process.execPath, ['--test', 'host/test/manual/channel-mac-smoke.mjs'], {
    stdio: 'inherit', timeout: 330_000, env: {
      ...(archives && { AIR_TEST_SEARCH: resolve(archives) }),
      HOME: dir, TMPDIR: dir, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', AIR_TEST_ZIP: output, AIR_TEST_SHA256: entry.sha256,
    },
  });
} finally { rmSync(dir, { recursive: true, force: true }); }
