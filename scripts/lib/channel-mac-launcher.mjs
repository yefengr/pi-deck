import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { must, SYSTEM_PATH } from './air-mac.mjs';

export const LAUNCHER = 'mac-app-v1';
export const BUNDLE = 'runtime/Pi Air Host.app';
export const EXECUTABLE = `${BUNDLE}/Contents/MacOS/PiAirHost`;
export const INFO = `${BUNDLE}/Contents/Info.plist`;
export const ICON = `${BUNDLE}/Contents/Resources/PiAirHost.icns`;
export const APP_MEMBERS = new Map([[EXECUTABLE, true], [INFO, false], [ICON, false],
  [`${BUNDLE}/Contents/_CodeSignature/CodeResources`, false]]);
const ID = 'com.pi-air.host';
const BAD = 'Pi Air Host 应用、签名或芯片类型不符。请核对原 ZIP 来源和摘要，重新解压后重试。';

function system(file, args) {
  const result = spawnSync(file, args, { encoding: 'utf8', timeout: 15_000, env: { PATH: SYSTEM_PATH, LC_ALL: 'C' } });
  must(result.status === 0, BAD);
  return result;
}

// 用户侧没有 Xcode。检查实际薄二进制和签名，不通过运行应用来做安装预检。
export function verifySignature(app, arch) {
  const bundle = join(app, BUNDLE);
  const meta = JSON.parse(system('/usr/bin/plutil', ['-convert', 'json', '-o', '-', join(app, INFO)]).stdout);
  must(meta.CFBundleIdentifier === ID && meta.CFBundleExecutable === 'PiAirHost' && meta.CFBundlePackageType === 'APPL' &&
    meta.CFBundleName === 'Pi Air Host' && meta.CFBundleDisplayName === 'Pi Air Host' && meta.LSBackgroundOnly === true &&
    meta.CFBundleIconFile === 'PiAirHost.icns' && meta.LSMinimumSystemVersion === '13.5' && /^[a-f0-9]{64}$/u.test(meta.PiAirNativeInput), BAD);
  const icon = readFileSync(join(app, ICON));
  must(icon.toString('ascii', 0, 4) === 'icns' && icon.readUInt32BE(4) === icon.length, BAD);
  system('/usr/bin/codesign', ['--verify', '--strict', '--all-architectures', bundle]);
  const details = system('/usr/bin/codesign', ['-d', '--verbose=4', '--entitlements', '-', bundle]);
  must(!details.stdout, BAD);
  const signature = details.stderr.split('\n');
  const cdhash = signature.find(line => /^CDHash=[a-f0-9]{40}$/u.test(line));
  must(cdhash && signature.includes(`Identifier=${ID}`) && signature.includes('Signature=adhoc') &&
    signature.includes(`Format=app bundle with Mach-O thin (${arch === 'arm64' ? 'arm64' : 'x86_64'})`) &&
    signature.some(line => /^CodeDirectory .* flags=0x10002\(adhoc,runtime\) /u.test(line)), BAD);
  return { input: meta.PiAirNativeInput, cdhash: cdhash.slice(7) };
}

// 此检查也用于 previous-app 与只还原四个签名成员的渠道核验；绝不执行或登记待验对象。
export function verifyLauncher(app, index, runtime) {
  const native = index.core.launcher === LAUNCHER;
  const bundle = join(app, BUNDLE);
  const exists = lstatSync(bundle, { throwIfNoEntry: false });
  must(Boolean(exists) === native, BAD);
  if (!native) return;
  must(realpathSync.native(bundle) === bundle, BAD);
  const paths = new Set(APP_MEMBERS.keys());
  function visit(key) {
    const path = join(app, key);
    const info = lstatSync(path);
    must(info.uid === process.getuid() && !(info.mode & 0o7022), BAD);
    if (info.isDirectory()) {
      must([...paths].some(name => name.startsWith(`${key}/`)), BAD);
      for (const name of readdirSync(path)) visit(`${key}/${name}`);
      return;
    }
    const executable = APP_MEMBERS.get(key);
    must(paths.delete(key) && info.isFile() && info.nlink === 1 && info.size > 0 && info.size <= 8 * 1024 ** 2 &&
      (info.mode & 0o777) === (executable ? 0o700 : 0o600), BAD);
    const rows = index.app.filter(row => row[0] === key);
    must(rows.length === 1 && rows[0][1] === executable &&
      rows[0][2] === createHash('sha256').update(readFileSync(path)).digest('hex'), BAD);
  }
  visit(BUNDLE);
  must(!paths.size, BAD);
  return (runtime?.verifySignature ?? verifySignature)(app, index.core.arch);
}
