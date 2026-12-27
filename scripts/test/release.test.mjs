import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { releaseOptions } from '../release.mjs';
import { checkComponents, waitForVerify } from '../lib/release-pr.mjs';

const repo = resolve(import.meta.dirname, '../..');
const sha = 'f'.repeat(40);
const fast = releaseOptions(['fast']);

test('Fast 只默认选择 PWA；Host、Relay、常规预发须显式选择', () => {
  assert.deepEqual([fast.pwa, fast.host, fast.relay], [true, false, false]);
  const standard = releaseOptions(['standard', '--host', '--relay', '--staging-only']);
  assert.deepEqual([standard.pwa, standard.host, standard.relay, standard.stagingOnly], [false, true, true, true]);
  for (const args of [['fast', '--staging-only'], ['fast', '--hos'], ['unknown'], ['fast', '-m', ' ']]) {
    assert.throws(() => releaseOptions(args));
  }
  for (const path of ['packages/protocol/src/control.ts', 'host/src/cli/main.ts', 'relay/package.json']) {
    assert.throws(() => checkComponents([path], fast), /配套范围/);
  }
  checkComponents(['packages/protocol/package.json'], releaseOptions(['fast', '--pwa', '--host']));
});

test('仅合并不默认选中 PWA，拒绝混入发布参数', () => {
  for (const mode of ['fast', 'standard']) {
    const options = releaseOptions([mode, '--merge-only']);
    assert.deepEqual([options.mergeOnly, options.pwa, options.host, options.relay], [true, false, false, false]);
    for (const flag of ['--pwa', '--host', '--relay', '--staging-only']) {
      assert.throws(() => releaseOptions([mode, '--merge-only', flag]), /仅合并/);
    }
  }
});

test('只消费本轮工作流、当前 SHA、GitHub Actions 签发的成功门禁', async () => {
  const info = { branch: `release/fast-${sha}`, head: sha, created: '2026-01-02', mode: 'fast' };
  const run = { id: 123, created_at: info.created, head_sha: sha, head_branch: info.branch,
    head_repository: { full_name: 'yefengr/pi-air' }, status: 'completed', conclusion: 'success' };
  const check = { name: 'Verify required', head_sha: sha, app: { id: 15368 }, conclusion: 'success',
    details_url: 'https://github.com/yefengr/pi-air/actions/runs/123/job/456' };
  const verify = (override, checks = [check]) => waitForVerify(info, path => path.startsWith('actions/') ?
    { workflow_runs: [{ ...run, ...override }] } : { check_runs: checks }, () => { throw new Error('未找到本轮检查'); });
  await verify({});
  for (const change of [{ created_at: '2026-01-01' }, { head_sha: 'old' }, { head_branch: 'other' },
    { head_repository: null }, { status: 'queued' }, { conclusion: 'cancelled' }]) await assert.rejects(verify(change));
  for (const change of [{ app: { id: 0 } }, { head_sha: 'other' }, { conclusion: 'skipped' }, { details_url: 'old' }]) {
    await assert.rejects(verify({}, [{ ...check, ...change }]), /Verify required/);
  }
  await assert.rejects(verify({}, []));
});

// 裸仓库模拟 origin；只有本地 Git 提交和对象是真实的，其他命令一律走临时目录里的替身。
function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'air-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'work');
  const bin = join(root, 'bin');
  const remote = join(root, 'remote');
  const bare = join(root, 'origin.git');
  mkdirSync(bin);
  mkdirSync(cwd);
  const env = {
    HOME: root, TMPDIR: root, PATH: `${bin}:/usr/bin:/bin`, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    GIT_ALLOW_PROTOCOL: 'file', MOCK_ROOT: root, MOCK_META: 'wss://air-relay.example.com', BARE: bare,
    MOCK_NODE: process.execPath, MOCK_FIXTURE: join(repo, 'scripts/test/deploy-command-mock.mjs'),
    GIT: execFileSync('which', ['git'], { encoding: 'utf8' }).trim(),
  };
  const git = (...args) => execFileSync(env.GIT, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  for (const side of ['local', 'remote']) writeFileSync(join(root, `${side}.json`), '{"images":{},"containers":{}}');
  for (const tool of ['docker', 'docker-compose', 'scp', 'ssh', 'curl']) {
    writeFileSync(join(bin, tool), `#!/bin/bash\nexec "$MOCK_NODE" "$MOCK_FIXTURE" ${tool} "$@"\n`, { mode: 0o700 });
  }
  const tool = (name, body) => writeFileSync(join(bin, name), `#!/bin/bash\nset -eu\n${body}\n`, { mode: 0o700 });
  tool('node', 'exec "$MOCK_NODE" "$@"');
  tool('git', `if [[ " $* " == *' remote get-url '* ]]; then echo 'https://github.com/yefengr/pi-air.git'; exit; fi
if [[ " $* " == *' ls-remote '* && -n \${MAIN_CHANGED-} ]]; then echo 'changed'; exit; fi
exec "$GIT" -c "url.$BARE.insteadOf=https://github.com/yefengr/pi-air.git" "$@"`);
  tool('pnpm', `if [[ $1 == verify:macos ]]; then
  "$GIT" rev-parse HEAD > "$MOCK_ROOT/macos-head"
else
  [[ $1 == --filter && $3 == pack && $4 == --out ]]
  echo test > "$5"
fi`);
  tool('gh', `exec "$MOCK_NODE" "$MOCK_ROOT/gh.mjs" "$@"`);
  writeFileSync(join(root, 'gh.mjs'), `
import {execFileSync} from 'node:child_process';
const git=(...args)=>execFileSync(process.env.GIT,['--git-dir',process.env.BARE,...args],{encoding:'utf8'}).trim();
const branch=git('for-each-ref','--format=%(refname:short)','refs/heads/release');
const head=git('rev-parse',branch),base=git('rev-parse','main');
const path=process.argv[3].replace('repos/yefengr/pi-air/','');
const answer=x=>console.log(JSON.stringify(x));
if(path==='pulls')answer({number:1,created_at:'2026'});
else if(path==='issues/1/comments')answer({});
else if(path.startsWith('actions/'))answer({workflow_runs:[{id:123,created_at:'2026',head_sha:head,head_branch:branch,head_repository:{full_name:'yefengr/pi-air'},status:'completed',conclusion:'success'}]});
else if(path.startsWith('commits/'))answer({check_runs:[{app:{id:15368},name:'Verify required',head_sha:head,conclusion:'success',details_url:'https://github.com/yefengr/pi-air/actions/runs/123/job/456'}]});
else if(path==='pulls/1')answer({state:'open',base:{ref:'main',sha:base},head:{sha:head,ref:branch},mergeable_state:'clean'});
else if(path==='pulls/1/merge' && process.argv.includes('sha='+head)){
  const tree=git('rev-parse',(process.env.BAD_TREE ? base : head)+'^{tree}');
  const sha=git('commit-tree',tree,'-p',base,'-m','squash');
  git('update-ref','refs/heads/main',sha);answer({merged:true,sha});
} else process.exit(1);`);
  for (const file of ['scripts/deploy-self-hosted.sh', 'scripts/lib/deploy-self-hosted-remote.sh',
    'scripts/lib/deploy-self-hosted-config.mjs', 'docker-compose.yml', 'docker/staging/compose.yml']) cpSync(join(repo, file), join(cwd, file));
  for (const pkg of ['pwa', 'relay', 'host']) {
    mkdirSync(join(cwd, pkg));
    writeFileSync(join(cwd, pkg, 'package.json'), '{"version":"1.0.0"}');
  }
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-qm', 'base');
  git('clone', '--bare', '.', bare);
  git('remote', 'add', 'origin', bare);
  git('switch', '-qc', 'topic');
  writeFileSync(join(cwd, 'pwa/package.json'), '{"version":"1.0.1"}');
  git('add', 'pwa/package.json');
  const relayUrl = environment => environment === 'staging' ? 'wss://air-relay-stg.example.com' : env.MOCK_META;
  function writeConfig(environment, dir = remote) {
    const host = environment === 'staging' ? 'air-stg.example.com' : 'air.example.com';
    writeFileSync(join(cwd, `deploy.air.${environment}.env`), `DEPLOY_SSH=your-ssh-alias
DEPLOY_USER=deploy-example
REMOTE_DIR=${dir}
IMAGE_NAMESPACE=pi-air-local
RELAY_VERSION=unchanged
PWA_VERSION=old
PI_AIR_DEFAULT_RELAY_URL=${relayUrl(environment)}
PWA_URL=https://${host}/app
RELAY_URL=${relayUrl(environment).replace('wss:', 'https:')}
`, { mode: 0o600 });
  }
  function install(environment, dir = remote) {
    mkdirSync(dir, { recursive: true });
    const compose = environment === 'staging' ? 'docker/staging/compose.yml' : 'docker-compose.yml';
    const project = environment === 'staging' ? 'pi-air-staging' : 'pi-air';
    cpSync(join(cwd, compose), join(dir, 'docker-compose.yml'));
    const state = `DEPLOY_ENVIRONMENT=${environment}\nIMAGE_NAMESPACE=pi-air-local\nRELAY_VERSION=unchanged\nPWA_VERSION=old\nPI_AIR_DEFAULT_RELAY_URL=${relayUrl(environment)}\n`;
    writeFileSync(join(dir, '.env'), state, { mode: 0o600 });
    const dbFile = join(root, 'remote.json');
    const db = JSON.parse(readFileSync(dbFile, 'utf8'));
    for (const [service, version, digit] of [['relay', 'unchanged', 'a'], ['pwa', 'old', 'b']]) {
      const id = `sha256:${digit.repeat(64)}`;
      db.images[`pi-air-local/pi-air-${service}-${environment}:${version}`] = { id, platform: 'linux/amd64' };
      db.containers[`${project}-${service}`] = { project, image: id };
    }
    writeFileSync(dbFile, JSON.stringify(db));
    return { state, db };
  }
  writeConfig('production');
  return { root, remote, git, env, cwd, install, writeConfig, release: (extra = {}) => spawnSync(process.execPath,
    [join(repo, 'scripts/release.mjs'), 'fast', '--pwa', '-m', 'change'],
    { cwd, encoding: 'utf8', env: { ...env, ...extra }, timeout: 30000 }) };
}

test('pnpm merge 只提交合并，跨组件也无需部署配置，不执行发布或本机验收', t => {
  const { root, cwd, env, git, remote } = fixture(t);
  rmSync(join(cwd, 'deploy.air.production.env'));
  mkdirSync(join(cwd, 'host/src'));
  writeFileSync(join(cwd, 'host/src/test.ts'), 'export {};\n');
  git('add', 'host/src/test.ts');
  const scripts = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).scripts;
  assert.equal(scripts['merge:standard'], 'node scripts/release.mjs standard --merge-only');
  const [node, path, ...args] = scripts.merge.split(' ');
  assert.equal(node, 'node');
  const result = spawnSync(process.execPath, [join(repo, path), ...args, '-m', 'merge only'],
    { cwd, env, encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /仅合并，不部署/);
  const head = git('rev-parse', 'HEAD');
  assert.equal(git('rev-parse', `origin/release/fast-${head}`), head);
  assert.equal(git('--git-dir', env.BARE, 'rev-parse', 'main^{tree}'), git('rev-parse', 'HEAD^{tree}'));
  for (const path of [remote, join(root, 'calls'), join(root, 'macos-head')]) assert.ok(!existsSync(path));
});

test('快速发布贯穿提交、PR、合并、一次构建、预装载、切换与健康检查，无预发配置也能完成', t => {
  const f = fixture(t);
  const before = f.install('production');
  const result = f.release();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const head = f.git('rev-parse', 'HEAD');
  const merged = f.git('rev-parse', 'FETCH_HEAD');
  assert.notEqual(head, merged);
  assert.equal(f.git('rev-parse', `origin/release/fast-${head}`), head);
  assert.match(readFileSync(join(f.remote, '.env'), 'utf8'), new RegExp(`PWA_VERSION=1.0.1-${merged}`));
  const calls = readFileSync(join(f.root, 'calls'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls.filter(c => c.args[0] === 'buildx').length, 1);
  assert.equal(calls.filter(c => c.args[0] === 'load').length, 1);
  assert.equal(calls.filter(c => c.args.includes('up')).length, 1);
  assert.equal(calls.find(c => c.args.includes('up')).args.at(-1), 'pwa');
  const after = JSON.parse(readFileSync(join(f.root, 'remote.json'), 'utf8'));
  assert.deepEqual(after.containers['pi-air-relay'], before.db.containers['pi-air-relay']);
  assert.ok(!JSON.stringify(calls).includes('staging'));
  assert.equal(existsSync(join(f.remote, '.deploy-lock')), false);
});

test('Standard 隔离检出验证 PR head，再从 main 拉取实际合入 SHA，用同一产物预装载预发和生产', t => {
  const { root, env, cwd, git, remote, install, writeConfig } = fixture(t);
  const checkout = join(root, 'standard');
  for (const environment of ['staging', 'production']) {
    const dir = join(remote, environment);
    writeConfig(environment, dir);
    install(environment, dir);
  }
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { mergeRelease } from '${new URL('../lib/release-pr.mjs', import.meta.url).href}';
    import { buildRelease, withPreparedServer } from '${new URL('../lib/release-deploy.mjs', import.meta.url).href}';
    import { readConfig } from '${new URL('../lib/deploy-self-hosted-config.mjs', import.meta.url).href}';
    const cwd = process.env.CHECKOUT, scratch = process.env.MOCK_ROOT;
    const sha = await mergeRelease({mode:'standard', pwa:true, message:'test'}, cwd);
    const production = readConfig('deploy.air.production.env', 'production');
    const staging = readConfig('deploy.air.staging.env', 'staging');
    const context = await buildRelease({sha, cwd, scratch, mode:'standard', pwa:true, targets:{staging, production}});
    for (const env of ['staging', 'production']) await withPreparedServer(context, env, activate => activate());
  `], { cwd, env: { ...env, CHECKOUT: checkout, MOCK_USE_STAGING_META: '1' }, encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const head = git('rev-parse', 'HEAD'), merged = git('-C', checkout, 'rev-parse', 'HEAD');
  assert.equal(readFileSync(join(root, 'macos-head'), 'utf8').trim(), head);
  assert.notEqual(merged, head);
  assert.equal(merged, git('--git-dir', env.BARE, 'rev-parse', 'main'));
  const db = JSON.parse(readFileSync(join(root, 'remote.json'), 'utf8'));
  assert.equal(db.containers['pi-air-staging-pwa'].image, db.containers['pi-air-pwa'].image);
});

test('合入树不同时不构建、不触碰部署目标', t => {
  const f = fixture(t);
  const result = f.release({ BAD_TREE: '1' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /代码树不匹配/);
  assert.equal(existsSync(join(f.root, 'calls')), false);
});

test('预装载后 main 推进：取消激活，释放锁，不改远端配置与容器', t => {
  const f = fixture(t);
  const before = f.install('production');
  const result = f.release({ MAIN_CHANGED: '1' });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /远端 main 已变化/);
  assert.equal(existsSync(join(f.remote, '.deploy-lock')), false);
  assert.equal(readFileSync(join(f.remote, '.env'), 'utf8'), before.state);
  const db = JSON.parse(readFileSync(join(f.root, 'remote.json'), 'utf8'));
  assert.equal(Object.keys(db.images).length, Object.keys(before.db.images).length + 1);
  assert.deepEqual(db.containers, before.db.containers);
});
