import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { planChannel, verifyChannelSource } from './lib/channel-plan.mjs';
import { componentInputs } from './lib/channel-inputs.mjs';

const usage = `仅预演，读取本地 origin/main 指向的提交，不发布、不改动版本记录。
用法：pnpm release:plan (--bootstrap-rc2 | --state <本地发布状态 JSON>) --parameters <构建输入 JSON>
     [--floor <已结算分发水位 JSON>] [--channel preview|stable] [--promote <历史预发版本> | --bump minor|major] [--force pwa|relay|host]`;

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
  if (!!values['bootstrap-rc2'] === (values.state !== undefined) || !values.parameters) throw new Error(usage);
  const state = values['bootstrap-rc2'] ? null : load(values.state);
  const parameters = load(values.parameters);
  const { channel = 'preview', promote, bump, force } = values;
  let main;
  try {
    main = execFileSync('git', ['--no-replace-objects', 'rev-parse', '--verify', 'refs/remotes/origin/main'], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch { throw new Error('找不到本地 origin/main'); }
  const sha = promote === undefined ? main : state?.catalog?.channels?.preview?.find(row => row.version === promote)?.sha;
  verifyChannelSource({ cwd, main, sha, previous: state?.catalog?.channels?.[channel]?.[0]?.sha });
  const inputs = componentInputs({ cwd, sha, parameters });
  const floor = values.floor === undefined ? undefined : load(values.floor);
  return planChannel({ state, floor, channel, inputs, sha, force, promote, bump });
}

if (import.meta.main) {
  if (process.argv.length === 3 && process.argv[2] === '--help') console.log(usage);
  else {
    try { console.log(JSON.stringify(previewChannel(process.argv.slice(2)), null, 2)); }
    catch (error) {
      console.error(error.code ? '无法执行发布预演，请核对参数及本地源码。' : error.message);
      process.exitCode = 1;
    }
  }
}
