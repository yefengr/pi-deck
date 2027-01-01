import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { planChannel, verifyChannelSource } from './lib/channel-plan.mjs';
import { componentInputs } from './lib/channel-inputs.mjs';

const promotionNotice = '仅为本地目录的条件预演。请先查询远端 release:channel candidates，核对来源资格、是否已晋升及正式号。';
const usage = `仅预演，不发布、不改动版本记录。
Preview：pnpm release:plan (--bootstrap-rc2 | --state <本地发布状态 JSON>) --parameters <构建输入 JSON>
     [--floor <已结算分发水位 JSON>] [--channel preview] [--bump minor|major] [--force pwa|relay|host]
     读取本地 origin/main 指向的提交。
Stable：pnpm release:plan --state <本地发布状态 JSON> --channel stable --promote <窗口内 Preview 版本>
     [--floor <已结算分发水位 JSON>]，不读取构建参数。
     ${promotionNotice}`;

function load(file) {
  try {
    const info = statSync(file);
    if (info.isFile() && info.size <= 1024 * 1024) {
      const value = JSON.parse(readFileSync(file, 'utf8'));
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    }
  } catch { /* 不回显本地路径或私有输入。 */ }
  throw new Error('无法读取有效的本地 JSON 对象');
}

export function previewChannel(args, cwd = process.cwd()) {
  const str = { type: 'string' };
  const { values } = parseArgs({ args, allowPositionals: false, options: {
    'bootstrap-rc2': { type: 'boolean' }, state: str, floor: str, parameters: str, channel: str, promote: str, bump: str, force: str,
  } });
  const { channel = 'preview', promote, bump, force, 'bootstrap-rc2': bootstrap } = values;
  const floor = () => values.floor === undefined ? undefined : load(values.floor);
  if (channel === 'stable') {
    if (bootstrap || !values.state || !promote || bump !== undefined || force !== undefined) throw new Error(usage);
    const state = load(values.state);
    const window = state.catalog?.channels?.preview;
    const sha = Array.isArray(window) ? window.find(row => row?.version === promote)?.sha : undefined;
    return planChannel({ state, floor: floor(), channel, sha, promote });
  }
  if (channel !== 'preview' || promote !== undefined || !!bootstrap === (values.state !== undefined) || !values.parameters) {
    throw new Error(usage);
  }
  const state = bootstrap ? null : load(values.state);
  const parameters = load(values.parameters);
  let main;
  try {
    main = execFileSync('git', ['--no-replace-objects', 'rev-parse', '--verify', 'refs/remotes/origin/main'], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch { throw new Error('找不到本地 origin/main'); }
  verifyChannelSource({ cwd, main, sha: main, previous: state?.catalog?.channels?.preview?.[0]?.sha });
  const inputs = componentInputs({ cwd, sha: main, parameters });
  return planChannel({ state, floor: floor(), channel, inputs, sha: main, force, bump });
}

if (import.meta.main) {
  if (process.argv.length === 3 && process.argv[2] === '--help') console.log(usage);
  else {
    try {
      const plan = previewChannel(process.argv.slice(2));
      if (plan.channel === 'stable') console.error(promotionNotice);
      console.log(JSON.stringify(plan, null, 2));
    } catch (error) {
      console.error(error.code ? '无法执行发布预演，请核对参数及本地源码。' : error.message);
      process.exitCode = 1;
    }
  }
}
