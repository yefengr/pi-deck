import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { run } from './release-pr.mjs';

export function digest(path) {
  if (!lstatSync(path).isFile()) throw new Error('RC 产物必须是普通文件。');
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

// 不递归打包：构建检出和暂存区中还有验收记录、日志和部署配置。
const sources = {
  'README.md': 'air-mac-install.md',
  'install.command': 'install.command',
  'install-air.mjs': 'install-air.mjs',
  'lib/air-mac.mjs': 'lib/air-mac.mjs',
  'lib/release-host.mjs': 'lib/release-host.mjs',
};

export function stageBundle(dir, { archive, version, sha }) {
  const manifest = { version, sha, archive: `pi-air-${version}.tgz`, digest: digest(archive) };
  if (!/^1\.0\.0-rc\.[1-9]\d*$/.test(version) || version === '1.0.0-rc.1' || !/^[a-f0-9]{40}$/.test(sha) ||
      basename(archive) !== manifest.archive) throw new Error('Mac 包版本、来源或文件名不匹配。');
  mkdirSync(dir);
  mkdirSync(join(dir, 'lib'));
  for (const [name, source] of Object.entries(sources)) {
    writeFileSync(join(dir, name), readFileSync(new URL(`../${source}`, import.meta.url)), { flag: 'wx' });
  }
  chmodSync(join(dir, 'install.command'), 0o755);
  writeFileSync(join(dir, manifest.archive), readFileSync(archive), { flag: 'wx' });
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx' });
  return [...Object.keys(sources), manifest.archive, 'manifest.json'];
}

export async function packMac({ scratch, archive, version, sha }) {
  const name = `pi-air-${version}-mac`;
  const zip = join(scratch, `${name}.zip`);
  const temp = mkdtempSync(join(scratch, 'zip-'));
  const dir = join(temp, name);
  const home = join(temp, 'isolated home');
  const env = { HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' };
  try {
    mkdirSync(home);
    const entries = stageBundle(dir, { archive, version, sha });
    await run('/usr/bin/zip', ['-X', '-q', zip, ...entries.map(file => `${name}/${file}`)], { cwd: temp, env });
    await run('/usr/bin/unzip', ['-q', zip], { cwd: home, env });
    const unpacked = join(home, name);
    if (entries.some(file => digest(join(dir, file)) !== digest(join(unpacked, file))) ||
        !(lstatSync(join(unpacked, 'install.command')).mode & 0o100)) throw new Error('Mac ZIP 解压验收失败。');
    // 从解压的真实入口预检；不进入交互、不操作全局包或用户服务。
    await run(process.execPath, ['--input-type=module', '-e', `
      import { readBundle, prepareMac } from './install-air.mjs';
      import { join } from 'node:path';
      const { archive, version } = readBundle(process.cwd());
      await prepareMac({ folder: process.env.HOME, archive: join(process.cwd(), archive), version, node: process.execPath });
    `], { cwd: unpacked, env, timeout: 360_000 });
    return digest(zip);
  } finally {
    rmSync(temp, { force: true, recursive: true });
  }
}
