import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir, release } from 'node:os';
import { join } from 'node:path';
import { BUILD_PATH } from './channel-build-process.mjs';
import { parallel, run } from './release-pr.mjs';
import { digest } from './verify-runner.mjs';
import { isSha } from './verify-source.mjs';

const manifests = ['package.json', 'host/package.json', 'pwa/package.json', 'relay/package.json', 'packages/protocol/package.json'];
const workflow = '.github/workflows/verify.yml';
const rules = [workflow, 'scripts/channel-release.mjs', 'scripts/verify-macos.sh',
  'scripts/lib/channel-proof.mjs', 'scripts/lib/channel-gate.mjs', 'scripts/lib/channel-gate-ci.mjs',
  'scripts/lib/channel-build-process.mjs', 'scripts/lib/release-pr.mjs', 'scripts/lib/channel-repository.mjs',
  'scripts/lib/channel-promotion.mjs', 'scripts/lib/channel-reservation.mjs', 'scripts/lib/channel-remote.mjs',
  'scripts/lib/channel-ssh.mjs', 'pwa/src/release/repository.ts',
  'pnpm-workspace.yaml', '.npmrc', '.node-version', 'pwa/vitest.config.ts', 'pwa/playwright.config.ts',
  'pwa/playwright.host.config.ts', 'host/test/manual/packed-host-smoke.mjs'];

// 只消去现有 Ubuntu browser 两个固定步骤之间的独立安装块。保留其余每一个字节，
// 不把其它 if、shell 表达式、换行或缩进变化当作系统包名变化。
function localWorkflow(text) {
  const start = '      - name: Install Chromium system dependencies\n        run: bash .github/scripts/install-chromium-deps.sh\n';
  const end = '      - run: pnpm --filter pwa exec playwright install --only-shell chromium\n';
  const prefix = "      - name: Install FFmpeg for Host media fixtures\n        if: matrix.suite == 'e2e-host'\n" +
    '        # 复用上一步已更新的 Ubuntu 软件源索引。Playwright 自带的录屏工具不能生成这些样本。\n' +
    '        run: sudo apt-get -o DPkg::Lock::Timeout=60 install -y --no-install-recommends ';
  const parts = text.split(start);
  if (parts.length !== 2 || !parts[0].includes('\n  browser:\n') || !parts[0].split('\n  browser:\n').at(-1).includes('\n    runs-on: ubuntu-24.04\n')) return text;
  const [block, tail, extra] = parts[1].split(end);
  if (extra !== undefined || tail === undefined || !block.startsWith(prefix) ||
      !/^[a-z0-9][a-z0-9+.-]*(?: [a-z0-9][a-z0-9+.-]*)*\n$/u.test(block.slice(prefix.length))) return text;
  return parts[0] + start + end + tail;
}

// 预合入、合入后判断是否强制可信重验、凭证匹配三处都使用同一指纹。
async function fingerprint(cwd, git, sha) {
  const [listing, ...scripts] = await parallel([git('ls-tree', '-rz', sha, '--', ...rules, 'scripts/lib', 'packages'),
    ...manifests.map(async path => {
      const pkg = JSON.parse(await git('show', `${sha}:${path}`));
      return [pkg.name, pkg.packageManager, pkg.scripts];
    })]);
  const files = [];
  for (const entry of listing.split('\0')) {
    const path = entry.slice(entry.indexOf('\t') + 1);
    if (/^packages\/[^/]+\/package\.json$/.test(path) && !manifests.includes(path)) throw new Error('工作区存在未映射验证步骤的包');
    if (path === workflow && entry.startsWith('100644 blob ')) {
      // run() 会 trim，不能用它读取原始工作流。
      const bytes = execFileSync('git', ['--no-replace-objects', 'cat-file', 'blob', `${sha}:${path}`], { cwd });
      files.push([path, digest(localWorkflow(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)))]);
    } else if (rules.includes(path) || /^scripts\/lib\/verify-[^/]+\.mjs$/.test(path)) files.push(entry);
  }
  return digest(JSON.stringify([files, scripts]));
}

export async function proofRoot(cwd) {
  const common = await run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd });
  const root = realpathSync(common);
  const stat = statSync(root);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o022) throw new Error('Git 公共目录归属或权限不符');
  return join(root, 'pi-air-preview-proof');
}

export async function bindingFacts({ cwd, sha, merge = false }) {
  if (!isSha(sha)) throw new Error('验证来源不完整');
  const git = (...args) => run('git', ['--no-replace-objects', ...args], { cwd });
  const [tree, lock, rulesHash, control, pnpm] = await parallel([
    git('rev-parse', `${sha}^{tree}`), git('rev-parse', `${sha}:pnpm-lock.yaml`), fingerprint(cwd, git, sha),
    git('rev-parse', 'HEAD'), run('pnpm', ['--version'], { cwd }),
  ]);
  if (!isSha(tree) || !isSha(lock) || !isSha(control) || !/^\d+\.\d+\.\d+$/.test(pnpm)) throw new Error('无法绑定本机验证环境');
  let mainOnly = false;
  if (merge) {
    if (sha !== control) throw new Error('本机验证提交已变化');
  } else if (control !== sha) {
    if (rulesHash !== await fingerprint(cwd, git, control)) throw new Error('验证规则或工作区已变化，请合入后使用新控制端完整取证');
  } else {
    const [, parent, extra] = (await git('rev-list', '--parents', '-1', sha)).split(' ');
    // 无法判明旧规则时只允许新主干完整重验。真实父提交还会在来源门禁与 GitHub 双重核对。
    mainOnly = !isSha(parent) || extra !== undefined || rulesHash !== await fingerprint(cwd, git, parent).catch(() => null);
  }
  return { schema: 3, tree, mode: 'fast', lock, rulesHash, mainOnly,
    environment: [process.platform, release(), process.arch, process.version, pnpm] };
}

// 浏览器可能由普通 Full 在 install 后首次准备，所以在 probe 前记录，在验收和复用时再查。
export function toolStamp(steps) {
  const tools = {};
  if (process.platform !== 'darwin') return tools;
  if (steps.some(s => ['host', 'host-e2e'].includes(s.id))) {
    const env = { PATH: `/opt/homebrew/opt/openssl@3/bin:${BUILD_PATH}`, LC_ALL: 'C' };
    for (const name of ['openssl', 'ffmpeg', 'ffprobe']) {
      try {
        tools[name] = digest(execFileSync(name, [name === 'openssl' ? 'version' : '-version'], { env, stdio: ['ignore', 'pipe', 'ignore'] }));
      } catch (error) {
        if (error.code !== 'ENOENT') throw new Error('无法核对本机媒体或证书工具版本');
        tools[name] = null;
      }
    }
  }
  if (steps.some(s => s.kind === 'probe')) {
    const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), 'Library/Caches/ms-playwright');
    // Playwright 的精确版本及对应 revision 由锁文件固定。额外识别本机缓存被清理或替换。
    const entries = readdirSync(cache).filter(name => /^chromium(?:_headless_shell)?-\d+$/.test(name)).sort();
    tools.chromium = digest(JSON.stringify([realpathSync(cache), entries.map(name => {
      const dir = join(cache, name);
      const cpu = process.arch === 'arm64' ? 'arm64' : 'x64';
      const binary = name.startsWith('chromium_headless_shell-') ?
        join(dir, `chrome-headless-shell-mac-${cpu}`, 'chrome-headless-shell') :
        join(dir, `chrome-mac-${cpu}`, 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
      const { dev, ino, size, ctimeMs } = statSync(existsSync(binary) ? binary : dir);
      return [name, dev, ino, size, ctimeMs];
    })]));
  }
  return tools;
}
