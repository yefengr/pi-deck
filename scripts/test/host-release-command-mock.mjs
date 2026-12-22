import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

const [tool, ...args] = process.argv.slice(2);
const root = process.env.MOCK_ROOT;
const statePath = join(root, 'remote-tags.json');
const callsPath = join(root, 'calls.jsonl');

const record = (entry) => appendFileSync(callsPath, `${JSON.stringify(entry)}\n`);
const out = (value = '') => process.stdout.write(value);
const fail = (message) => {
  process.stderr.write(`${message}\n`);
  process.exit(1);
};
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const hasOidc = () => ['NPM_ID_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_URL', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN']
  .some((name) => Object.hasOwn(process.env, name));
const realGit = (gitArgs, options = {}) => spawnSync(process.env.MOCK_GIT, gitArgs, { encoding: 'utf8', ...options });
const gitValue = (...gitArgs) => {
  const result = realGit(gitArgs);
  if (result.status !== 0) fail(`mock git ${gitArgs.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
};
const remoteState = () => JSON.parse(readFileSync(statePath, 'utf8'));
const hostTag = /^refs\/tags\/host-v\d+\.\d+\.\d+$/;

// 远端只存在于这个 JSON 状态里：push 记录标签对象，ls-remote 回放同一份状态，绝不联网。
function gitPush() {
  assert.equal(args[0], 'push');
  assert.equal(args[1], 'origin');
  assert.equal(args.length, 3);
  const ref = args[2];
  assert.match(ref, hostTag);
  assert.equal(gitValue('cat-file', '-t', ref), 'tag', 'pushed Host tag must be annotated');
  const state = remoteState();
  state.tags[ref] = { object: gitValue('rev-parse', ref), commit: gitValue('rev-parse', `${ref}^{commit}`) };
  writeFileSync(statePath, JSON.stringify(state));
  out(`mock pushed ${ref}\n`);
}

function gitLsRemote() {
  assert.equal(args[1], 'origin');
  const refs = args.slice(2);
  assert.ok(refs.length > 0);
  const state = remoteState();
  const lines = [];
  for (const ref of refs) {
    const peeled = ref.endsWith('^{}');
    const name = peeled ? ref.slice(0, -3) : ref;
    assert.match(name, hostTag);
    const entry = state.tags[name];
    if (!entry || (peeled && !entry.commit)) continue;
    lines.push(`${peeled ? entry.commit : entry.object}\t${ref}`);
  }
  out(lines.length ? `${lines.join('\n')}\n` : '');
}

function git() {
  record({ tool: 'git', args });
  if (args[0] === 'push') return gitPush();
  if (args[0] === 'ls-remote') return gitLsRemote();
  const result = realGit(args, { stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
}

function npm() {
  if (args[0] === '--version') {
    record({ tool: 'npm', args });
    return out(process.env.MOCK_NPM_VERSION ?? '11.20.0');
  }
  const staged = args[0] === 'stage' && args[1] === 'publish';
  assert.ok(staged || args[0] === 'publish', `unexpected npm invocation: ${args.join(' ')}`);
  const archive = args[staged ? 2 : 1];
  assert.ok(existsSync(archive), 'npm publish must receive the packed tarball');
  const userconfig = process.env.NPM_CONFIG_USERCONFIG;
  // npmrc 只允许保留字面占位，绝不把 token 值写进调用记录或日志。
  let npmrc = null;
  if (userconfig) {
    assert.equal(readFileSync(userconfig, 'utf8'), '//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n',
      'npmrc must keep the literal placeholder instead of the token value');
    npmrc = { path: userconfig, mode: statSync(userconfig).mode & 0o777, placeholderOnly: true };
  }
  record({
    tool: 'npm',
    args,
    cwd: process.cwd(),
    tokenSet: Boolean(process.env.NPM_TOKEN),
    oidcSet: hasOidc(),
    actionsOidcSet: ['ACTIONS_ID_TOKEN_REQUEST_URL', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN']
      .every((name) => Boolean(process.env[name])),
    archive: { path: archive, sha256: sha256(archive) },
    npmrc,
  });
  if (process.env.MOCK_NPM_FAIL === '1') fail('mock npm publish failure');
  out('+ mock publish\n');
}

function pnpm() {
  assert.equal(args[0], '--filter');
  const filter = args[1];
  const rest = args.slice(2);
  assert.ok(['build', 'typecheck', 'test', 'pack'].includes(rest[0]), `unexpected pnpm invocation: ${rest.join(' ')}`);
  const entry = { tool: 'pnpm', filter, args: rest, tokenSet: Boolean(process.env.NPM_TOKEN), oidcSet: hasOidc() };
  if (rest[0] === 'pack') {
    const archive = rest[rest.indexOf('--out') + 1];
    writeFileSync(archive, `mock tarball bytes for ${filter} ${process.env.MOCK_TARBALL_MARKER ?? 'default'}`);
    entry.archive = { path: archive, sha256: sha256(archive) };
  }
  record(entry);
  out('');
}

function curl() {
  assert.ok(args.includes('--disable'));
  assert.ok(args.includes('--silent') && args.includes('--show-error'));
  assert.ok(!args.includes('--location') && !args.includes('--insecure'));
  assert.ok(args.includes('--output'));
  const output = args[args.indexOf('--output') + 1];
  assert.equal(args[args.indexOf('--write-out') + 1], '%{http_code}');
  assert.equal(args.at(-1), `https://registry.npmjs.org/@yefengr%2fpi-deck/${process.env.MOCK_REGISTRY_VERSION ?? '2.0.0'}`);

  const metadata = process.env.MOCK_REGISTRY_METADATA;
  if (output !== '/dev/null') {
    assert.notEqual(metadata, undefined, 'status-only queries must discard the body');
    assert.ok(resolve(output).startsWith(`${root}${sep}`), 'registry metadata must stay inside the fixture');
  }
  const sequence = (process.env.MOCK_REGISTRY ?? '404').split(',');
  const previous = sequence.length === 1 ? 0 : readFileSync(callsPath, 'utf8').trim().split('\n').filter(Boolean)
    .filter((line) => JSON.parse(line).tool === 'curl').length;
  const status = sequence[Math.min(previous, sequence.length - 1)];
  record({ tool: 'curl', args, output, status });
  if (status === 'network') fail('curl: (7) Failed to connect to registry.npmjs.org port 443');
  assert.match(status, /^\d{3}$/);
  if (output !== '/dev/null') writeFileSync(output, status === '200' ? metadata : '{}');
  out(status);
}

function sleep() {
  record({ tool: 'sleep', args });
}

function gh() {
  record({ tool: 'gh', args });
  if (args[0] === 'api') {
    assert.equal(args[1], '--include');
    assert.match(args[2], /^repos\/yefengr\/pi-deck\/releases\/tags\/host-v\d+\.\d+\.\d+$/);
    const tag = args[2].split('/').at(-1);
    const mode = process.env.MOCK_GH_API ?? (remoteState().releases?.includes(tag) ? '200' : '404');
    if (mode === 'network') fail('gh: dial tcp: lookup api.github.com: no such host');
    assert.match(mode, /^\d{3}$/);
    const status = Number(mode);
    assert.ok([200, 404, 500].includes(status), `unexpected mocked GitHub status: ${mode}`);
    out(`HTTP/2.0 ${status} ${status === 200 ? 'OK' : 'Not Found'}\n\n{"mock":true}\n`);
    process.exit(status === 200 && process.env.MOCK_GH_EXIT !== '1' ? 0 : 1);
  }
  if (args[0] === 'release' && args[1] === 'create') {
    if (process.env.MOCK_GH_CREATE_FAIL === '1') fail('gh: release create failed');
    const tag = args[2];
    const state = remoteState();
    assert.ok(state.tags[`refs/tags/${tag}`], 'the remote tag must exist before creating the release');
    state.releases ??= [];
    assert.ok(!state.releases.includes(tag), 'an existing release must not be recreated');
    state.releases.push(tag);
    writeFileSync(statePath, JSON.stringify(state));
    return out('https://github.com/yefengr/pi-deck/releases/tag/mock\n');
  }
  fail(`unexpected gh invocation: ${args.join(' ')}`);
}

function node() {
  const index = args.findIndex((arg) => arg.endsWith('host/test/manual/packed-host-smoke.mjs'));
  if (index === -1) {
    const result = spawnSync(process.execPath, args, { stdio: 'inherit' });
    process.exitCode = result.status ?? 1;
    return;
  }
  const tarball = args[index + 1];
  record({
    tool: 'node',
    kind: 'smoke',
    args,
    tarball,
    sha256: sha256(tarball),
    bytes: statSync(tarball).size,
    tokenSet: Boolean(process.env.NPM_TOKEN),
    oidcSet: hasOidc(),
  });
  if (process.env.MOCK_SMOKE_FAIL === '1') fail('mock packed smoke failure');
  if (process.env.MOCK_SMOKE_MUTATE === '1') appendFileSync(tarball, 'mutated after smoke\n');
}

const handlers = { npm, pnpm, curl, gh, git, node, sleep };
const handler = handlers[tool];
if (!handler) fail(`unexpected mock tool: ${tool}`);
handler();
