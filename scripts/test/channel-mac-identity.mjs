// 真实双架构构建与原件还原，不访问发布服务、不登记应用、不写入账户 LaunchAgents。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { verifyNativePackage } from '../../host/dist/daemon/macos-native-package.js';
import { SYSTEM_PATH } from '../lib/air-mac.mjs';
import { buildMacCore, wrapMacCore } from '../lib/channel-mac-bundle.mjs';
import { NODE, readVerifiedIndex } from '../lib/channel-mac-format.mjs';
import { LAUNCHER, verifyLauncher } from '../lib/channel-mac-launcher.mjs';
import { prepareApp } from '../lib/channel-smoke-package.mjs';

assert.ok(process.platform === 'darwin' && process.argv.length === 3, '请传入官方 Node 双架构归档目录');
const root = mkdtempSync(join(realpathSync('/tmp'), 'air identity-'));
const env = { HOME: root, TMPDIR: root, PATH: SYSTEM_PATH };
const host = { id: 37, data: 2, payloads: {} };
const download = { version: '1.0.0' };
const files = {};
try {
  for (const arch of ['arm64', 'x64']) {
    const runtime = resolve(process.argv[2], `${arch}.tar.xz`);
    const source = join(root, `${arch}.core.zip`);
    const expected = await buildMacCore({ build: host.id, arch, runtime, output: source });
    host.payloads[arch] = expected;
    files[arch] = join(root, `${arch}.zip`);
    download[arch] = wrapMacCore({ source, expected, build: host.id, arch, data: host.data, channel: 'stable',
      version: download.version, output: files[arch] });
    const dir = join(root, arch);
    const app = join(dir, 'app');
    execFileSync('/usr/bin/ditto', ['-x', '-k', '--qtn', files[arch], dir], { env });
    const manifest = JSON.parse(readFileSync(join(app, 'manifest.json')));
    assert.equal(Object.keys(manifest).length, 7);
    const index = readVerifiedIndex(app, manifest);
    assert.equal(index.core.launcher, LAUNCHER);
    const proof = verifyLauncher(app, index);
    execFileSync(join(app, NODE), ['--input-type=module', '-e',
      `import {verifyApp} from './lib/channel-mac-format.mjs'; verifyApp(process.cwd() + '/app', undefined, true);`], { cwd: dir, env });
    const copy = join(root, `${arch} copy`);
    execFileSync('/usr/bin/ditto', ['--extattr', '--qtn', app, copy], { env });
    chmodSync(copy, 0o700);
    verifyNativePackage(copy, manifest);
    assert.deepEqual(verifyLauncher(copy, index), proof);
    console.log({ arch, core: expected.sha256, ...proof });
  }
  const product = join(root, 'isolated');
  mkdirSync(product, { mode: 0o700 });
  const digest = await prepareApp({ root, product, app: join(product, 'app') }, { host, download, files }, 'http://127.0.0.1:1');
  console.log('M8 双架构核心逐字节还原通过', digest);
} finally { rmSync(root, { recursive: true, force: true }); }
