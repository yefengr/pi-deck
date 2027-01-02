// 仅可信 Mac 构建端使用。输入与渠道、Node、JS、构建号及检出路径无关。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { must, SYSTEM_PATH } from './air-mac.mjs';
import { fileSummary } from './channel-mac-format.mjs';
import { APP_MEMBERS, BUNDLE, EXECUTABLE, ICON, INFO, verifySignature } from './channel-mac-launcher.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const sources = ['host/macos/PiAirHost.swift', 'host/macos/Info.plist', 'pwa/public/app-icon-512.png'];
const sign = ['--sign', '-', '--options', 'runtime', '--timestamp=none'];

function compile(app, arch, scratch) {
  const work = mkdtempSync(join(scratch, '.native-'));
  const run = (file, args) => execFileSync(file, args, { cwd: work, encoding: 'utf8', timeout: 150_000,
    env: { PATH: SYSTEM_PATH, HOME: work, TMPDIR: work, LC_ALL: 'C', TZ: 'UTC' } }).trim();
  try {
    const target = `${arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-macosx13.5`;
    const flags = ['-O', '-whole-module-optimization', '-target', target, '-module-name', 'PiAirHost'];
    const toolchain = run('/usr/bin/swiftc', ['--version']).split('\n')[0];
    const sdk = run('/usr/bin/xcrun', ['--sdk', 'macosx', '--show-sdk-build-version']);
    const recipe = { target, toolchain, sdk, flags, sign, script: fileSummary(import.meta.filename).sha256,
      sources: sources.map(name => fileSummary(join(repo, name)).sha256) };
    const input = createHash('sha256').update(JSON.stringify(recipe)).digest('hex');
    for (const name of [INFO, ICON, EXECUTABLE]) mkdirSync(dirname(join(app, name)), { recursive: true, mode: 0o700 });
    copyFileSync(join(repo, sources[0]), join(work, 'PiAirHost.swift'));
    copyFileSync(join(repo, sources[1]), join(app, INFO));
    for (const [key, value] of Object.entries({ PiAirNativeInput: input, PiAirToolchain: toolchain, PiAirSDK: sdk, PiAirTarget: target })) {
      run('/usr/bin/plutil', ['-insert', key, '-string', value, join(app, INFO)]);
    }
    mkdirSync(join(work, 'Host.iconset'));
    for (const size of [16, 32, 128, 256, 512]) {
      for (const scale of [1, 2]) {
        const pixels = String(size * scale);
        const path = `Host.iconset/icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`;
        run('/usr/bin/sips', ['-z', pixels, pixels, join(repo, sources[2]), '--out', path]);
      }
    }
    run('/usr/bin/iconutil', ['-c', 'icns', 'Host.iconset', '-o', join(app, ICON)]);
    run('/usr/bin/swiftc', [...flags, 'PiAirHost.swift', '-o', 'PiAirHost']);
    copyFileSync(join(work, 'PiAirHost'), join(app, EXECUTABLE));
    for (const name of [INFO, ICON, EXECUTABLE]) chmodSync(join(app, name), name === EXECUTABLE ? 0o700 : 0o600);
    const mask = process.umask(0o077);
    try { run('/usr/bin/codesign', [...sign, join(app, BUNDLE)]); }
    finally { process.umask(mask); }
    const identity = verifySignature(app, arch);
    must(identity.input === input, '原生输入指纹不符');
    return { ...identity, members: [...APP_MEMBERS.keys()].map(name => fileSummary(join(app, name)).sha256) };
  } finally { rmSync(work, { recursive: true, force: true }); }
}

export function buildLauncher(app, arch, scratch) {
  must(['arm64', 'x64'].includes(arch), '原生架构不符');
  const first = compile(app, arch, scratch);
  const other = mkdtempSync(join(scratch, '.reproduce-'));
  try {
    must(isDeepStrictEqual(first, compile(other, arch, scratch)), '相同输入未复现 Pi Air Host 的已签原件，停止构建');
    return first;
  } finally { rmSync(other, { recursive: true, force: true }); }
}
