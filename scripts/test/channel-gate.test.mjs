import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { verifySourceGate } from '../lib/channel-gate.mjs';
import { run } from '../lib/release-pr.mjs';

const defaultRepo = 'yefengr/pi-air';
const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const sha = 'c'.repeat(40);
const newer = 'd'.repeat(40);
const tree = 'e'.repeat(40);
const promote = '1.0.0-rc.3';
const pr = '126';
const cwd = '/isolated/channel';
const workflowPath = 'actions/workflows/verify.yml';
const refPath = 'git/ref/heads/main';
const prPath = 'pulls/126';
const jobsPath = 'actions/runs/401/attempts/1/jobs?per_page=100';
const checkPath = 'check-suites/501/check-runs?filter=all&per_page=100';
const dispatchLatestPath = 'actions/workflows/301/runs?event=workflow_dispatch&branch=main&per_page=1';
const configCmd = 'config --null --get-regexp ^remote\\.origin\\.(url|pushurl)$';
const names = ['Verify plan', 'Verify required', 'Core (ubuntu-24.04)',
  ...['e2e-preview', 'e2e-host', 'app', 'layout', 'remaining'].map(suite => `Browser (ubuntu-24.04, ${suite})`)];
const success = { status: 'completed', conclusion: 'success' };
const codeDiff = path => `:100644 100644 ${base} ${head} M\0${path}\0`;

function fixture({ kind = 'pr', fast = false, repo = defaultRepo, channel = 'preview', overrides = {}, git = {},
  commits = {}, realGit } = {}) {
  const source = { base, head, sha, tree, ...commits };
  const dispatch = kind !== 'pr';
  const historic = kind === 'historic';
  const explicitSource = historic || kind === 'dispatch-source';
  const branch = fast ? `release/fast-${source.head}` : 'maint/changes';
  const main = historic ? newer : source.sha;
  const input = { cwd, repo, sha: source.sha, main, channel, pr, head: source.head, base: source.base, runId: '401', attempt: '1',
    ...(historic ? { promote, sourceRecord: { version: promote, sha: source.sha, privateNotes: 'do-not-copy' } } : {}) };
  const repository = { full_name: repo, id: 201, fork: false };
  const pull = {
    number: Number(pr), state: 'closed', merged: true, draft: false, merge_commit_sha: source.sha, user: { login: 'yefengr' },
    head: { repo: repository, ref: branch, sha: source.head }, base: { repo: repository, ref: 'main', sha: source.base },
    created_at: '2026-12-28T03:00:00Z', merged_at: '2026-12-28T04:00:00Z',
  };
  const event = dispatch ? 'workflow_dispatch' : 'pull_request';
  const runHead = dispatch ? main : source.head;
  const candidate = {
    id: 401, run_attempt: 1, check_suite_id: 501, workflow_id: 301, head_sha: runHead,
    event, head_branch: dispatch ? 'main' : branch, repository, head_repository: repository, ...success,
    actor: { login: 'yefengr' }, pull_requests: [], created_at: dispatch ? '2026-12-28T05:00:00Z' : '2026-12-28T03:01:00Z',
    display_title: explicitSource ? `Verify source ${source.sha}` : 'Verify',
  };
  const jobs = names.map((name, index) => ({
    ...success, name, head_sha: runHead, id: 601 + index, run_id: 401, run_attempt: 1,
    check_run_url: `https://api.github.com/repos/${repo}/check-runs/${701 + index}`,
    ...(dispatch ? { steps: index === 1 ? [] : [{
      ...success, conclusion: explicitSource ? 'success' : 'skipped',
      name: index === 0 ? 'Check historical Markdown links with trusted checker' : 'Confirm historical source checkout',
    }] } : {}),
    ...(fast && index >= 2 ? { conclusion: 'skipped' } : {}),
  }));
  const checks = jobs.map((job, index) => ({
    status: job.status, conclusion: job.conclusion, name: job.name, head_sha: runHead, id: 701 + index,
    app: { id: 15368 }, check_suite: { id: 501 }, details_url: `https://github.com/${repo}/actions/runs/401/job/${job.id}`,
  }));
  const latestPath = `actions/workflows/301/runs?event=${event}&branch=${encodeURIComponent(candidate.head_branch)}&per_page=1`;
  const api = {
    [refPath]: { ref: 'refs/heads/main', object: { type: 'commit', sha: main } },
    [prPath]: pull,
    [`git/commits/${source.sha}`]: { sha: source.sha, tree: { sha: source.tree }, parents: [{ sha: source.base }] },
    [`git/commits/${source.head}`]: { sha: source.head, tree: { sha: source.tree } },
    [workflowPath]: { path: '.github/workflows/verify.yml', id: 301, state: 'active' },
    'actions/runs/401': candidate,
    [latestPath]: { workflow_runs: [candidate] },
    [jobsPath]: { total_count: jobs.length, jobs },
    [checkPath]: { total_count: checks.length, check_runs: checks },
  };
  const rawDiff = `diff --raw --no-abbrev --no-renames -z --no-ext-diff --no-textconv --ignore-submodules=none --no-relative ${source.base} ${source.sha} --`;
  const commands = {
    [configCmd]: `remote.origin.url\nhttps://github.com/${repo}.git\0`,
    'remote get-url --all origin': `https://github.com/${repo}.git`,
    'remote get-url --push --all origin': `git@github.com:${repo}.git`,
    [`check-ref-format refs/heads/${branch}`]: '',
    [`cat-file -t ${main}`]: 'commit', [`cat-file -t ${source.sha}`]: 'commit',
    [`rev-list --parents -n 1 ${source.sha}`]: `${source.sha} ${source.base}`,
    [`rev-parse --verify ${source.sha}^{tree}`]: source.tree,
    [`merge-base --is-ancestor ${source.sha} ${main}`]: '',
    [rawDiff]: codeDiff('scripts/example.mjs'),
  };
  const calls = [];
  const unexpected = [];
  const deps = {
    async run(cmd, args, options) {
      let key, expected, changes;
      try {
        if (cmd === 'gh') {
          assert.deepEqual(args.slice(0, 5), ['api', '--hostname', 'github.com', '--method', 'GET']);
          assert.equal(args.length, 6);
          assert.ok(args[5].startsWith(`repos/${repo}/`));
          key = args[5].slice(`repos/${repo}/`.length);
          assert.ok(Object.hasOwn(api, key), key);
          expected = api[key];
          changes = overrides;
        } else {
          assert.equal(cmd, 'git');
          assert.deepEqual(args.slice(0, 2), ['--no-replace-objects', '-C']);
          assert.equal(options.env.GIT_ALLOW_PROTOCOL, '');
          assert.equal(options.env.GIT_NO_LAZY_FETCH, '1');
          assert.equal(options.env.GIT_GRAFT_FILE, '/dev/null');
          assert.equal(options.env.GIT_INDEX_FILE, undefined);
          if (realGit) return realGit(cmd, args, options);
          key = args.slice(3).join(' ');
          assert.ok(Object.hasOwn(commands, key), key);
          expected = commands[key];
          changes = git;
        }
      } catch (error) {
        unexpected.push(error);
        throw error;
      }
      calls.push(key);
      const change = changes[key];
      const value = typeof change === 'function' ? change(structuredClone(expected), calls.filter(call => call === key).length) : change ?? expected;
      return cmd === 'gh' ? JSON.stringify(value) : value;
    },
  };
  return { verify: more => verifySourceGate({ ...input, ...more }, deps), calls, unexpected, latestPath, rawDiff, candidate, pull };
}

async function rejectWith(f, message, input) {
  await assert.rejects(f.verify(input), message);
  assert.deepEqual(f.unexpected, []);
}

const mutateRun = mutate => (payload, count) => {
  mutate(payload.workflow_runs[0], count);
  return payload;
};

test('Preview 兼容两个获准仓库的完整 PR；Stable 支持新仓的完整 PR', async () => {
  for (const [repo, channel] of [['yefengr/pi-deck', 'preview'], [defaultRepo, 'preview'], [defaultRepo, 'stable']]) {
    const f = fixture({ repo, channel });
    const result = await f.verify();
    assert.deepEqual(result, {
      repo, sha, main: sha, tree, channel, pr, head, base, mode: 'full', runId: '401', attempt: '1', event: 'pull_request',
      workflow: '.github/workflows/verify.yml', workflowId: 301, runHeadSha: head, checkSuiteId: 501,
      checks: Object.fromEntries(names.map((name, index) => [name, 701 + index])),
    });
    assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
    assert.deepEqual(f.unexpected, []);
    for (const key of [refPath, prPath, f.latestPath, workflowPath, 'remote get-url --push --all origin']) {
      assert.equal(f.calls.filter(call => call === key).length, 2, key);
    }
  }
});

test('Stable 直接 main 和历史晋升的手动验证均核对工作流 SHA，不把它当批准 PR head 或实际历史来源', async () => {
  const direct = await fixture({ kind: 'dispatch', channel: 'stable' }).verify();
  assert.equal(direct.workflowSha, sha);
  assert.equal(direct.head, head);
  assert.equal(direct.mode, 'full');
  await fixture({ kind: 'dispatch', channel: 'stable', overrides: {
    [dispatchLatestPath]: mutateRun(row => { row.display_title = 'Latest main commit'; }),
  } }).verify();
  await fixture({ kind: 'dispatch-source', channel: 'stable' }).verify();
  const f = fixture({ kind: 'historic', channel: 'stable' });
  const historic = await f.verify();
  assert.equal(historic.workflowSha, newer);
  assert.equal(historic.runHeadSha, newer);
  assert.equal(historic.sha, sha);
  assert.equal(historic.head, head);
  assert.equal(historic.promote, promote);
  assert.deepEqual(f.unexpected, []);
  assert.ok(!JSON.stringify(historic).includes('do-not-copy'));
  await rejectWith(fixture({ kind: 'dispatch' }), /直接预发必须/);
  for (const display_title of ['Verify', `Verify source ${newer}`, `Verify source ${sha} extra`]) {
    await rejectWith(fixture({ kind: 'historic', channel: 'stable', overrides: {
      [dispatchLatestPath]: mutateRun(row => { row.display_title = display_title; }),
    } }), /运行名未绑定/);
  }
  await rejectWith(fixture({ kind: 'historic', channel: 'stable', overrides: {
    [dispatchLatestPath]: mutateRun(row => { row.head_sha = sha; }),
  } }), /仓库、事件、提交/);
  await rejectWith(fixture({ kind: 'historic', channel: 'stable', overrides: {
    'actions/runs/401': run => ({ ...run, event: 'pull_request' }),
  } }), /历史晋升必须使用/);
  await rejectWith(fixture({ kind: 'historic', channel: 'stable', overrides: {
    [jobsPath]: p => { p.jobs[7].steps[0].conclusion = 'skipped'; return p; },
  } }), /没有按运行名实际检出/);
  await rejectWith(fixture({ kind: 'dispatch', channel: 'stable', overrides: {
    [dispatchLatestPath]: mutateRun(row => { row.display_title = `Verify source ${sha}`; }),
  } }), /没有按运行名实际检出/);
  await rejectWith(fixture({ kind: 'dispatch', channel: 'stable', overrides: {
    [jobsPath]: p => { p.jobs[7].steps[0].conclusion = 'success'; return p; },
  } }), /没有按运行名实际检出/);
});

test('只允许维护者显式首轮 Fast 代码 PR 轻门禁，不把 docs 或不完整 full 当 Fast', async () => {
  const f = fixture({ fast: true });
  const result = await f.verify();
  assert.equal(result.mode, 'fast');
  assert.deepEqual(result.checks, { 'Verify plan': 701, 'Verify required': 702 });
  const withoutSkipped = fixture({ fast: true, overrides: {
    [jobsPath]: row => ({ total_count: 2, jobs: row.jobs.slice(0, 2) }),
  } });
  assert.deepEqual((await withoutSkipped.verify()).checks, result.checks);
  await rejectWith(fixture({ fast: true, channel: 'stable' }), /需要完整 Verify/);
  await rejectWith(fixture({ fast: true, git: { [f.rawDiff]: codeDiff('README.md') } }), /仅 Markdown/);
  await rejectWith(fixture({ fast: true, git: { [f.rawDiff]: 'bad\0' } }), /无法核实代码变更/);
  const noOwner = fixture({ fast: true, overrides: { [prPath]: p => ({ ...p, user: { login: 'other' } }) } });
  await rejectWith(noOwner, /维护者显式 Fast/);
  await rejectWith(fixture({ fast: true, overrides: {
    [f.latestPath]: mutateRun(row => { row.actor.login = 'other'; }),
  } }), /维护者显式 Fast/);
  await rejectWith(fixture({ fast: true, overrides: {
    [f.latestPath]: mutateRun((row, n) => { if (n === 2) row.actor.login = 'other'; }),
  } }), /核对期间/);
  await rejectWith(fixture({ overrides: {
    [jobsPath]: row => ({ total_count: 2, jobs: row.jobs.slice(0, 2) }),
  } }), /维护者显式 Fast/);
  await rejectWith(fixture({ kind: 'dispatch', channel: 'stable', overrides: {
    [jobsPath]: row => ({ total_count: 2, jobs: row.jobs.slice(0, 2) }),
  } }), /需要完整 Verify/);
});

test('非法仓库、编号、SHA、晋升记录或历史直接发布不执行任何命令', async () => {
  for (const input of [{ repo: 'other/pi-air' }, { repo: 'yefengr/pi-deck', channel: 'stable' }, { cwd: 'relative' },
    { head: `${head}\n` }, { sha: '0'.repeat(40) }, { base: sha }, { runId: 401 }, { pr: '0126' },
    { attempt: '0' }, { attempt: '2.5' }, { runId: '9007199254740992' }, { promote }, { main: newer }]) {
    const f = fixture();
    await rejectWith(f, /发布门禁需要|晋升须提供|直接发布只接受/, input);
    assert.deepEqual(f.calls, []);
  }
  await rejectWith(fixture({ kind: 'historic', channel: 'stable' }), /晋升须提供/, { sourceRecord: { version: promote, sha: newer } });
  await rejectWith(fixture({ kind: 'historic', channel: 'stable' }), /晋升须提供/, { promote: '1.0.0' });
});

test('拒绝 origin、main、同仓合入 PR、squash 父、树或祖先不一致', async () => {
  for (const git of [
    { [configCmd]: `remote.origin.url\nhttps://github.com/${defaultRepo}\0remote.origin.url\nhttps://github.com/${defaultRepo}.git\0` },
    { 'remote get-url --all origin': 'https://github.com/yefengr/pi-deck' },
    { 'remote get-url --push --all origin': 'git@unknown:private' },
  ]) await rejectWith(fixture({ git }), /origin 必须/);
  await rejectWith(fixture({ overrides: { [refPath]: ref => ({ ...ref, object: { ...ref.object, sha: newer } }) } }), /当前 main/);
  for (const mutate of [p => { p.head.repo = { ...p.head.repo, id: 9 }; }, p => { p.head.repo.fork = true; },
    p => { p.base.ref = 'not-main'; }, p => { p.base.sha = newer; }, p => { p.head.sha = newer; },
    p => { p.draft = true; }, p => { p.state = 'open'; }, p => { p.merge_commit_sha = newer; }]) {
    await rejectWith(fixture({ overrides: { [prPath]: p => { mutate(p); return p; } } }), /来源必须是指定同仓/);
  }
  await rejectWith(fixture({ git: { [`rev-list --parents -n 1 ${sha}`]: `${sha} ${base} ${head}` } }), /唯一父提交/);
  await rejectWith(fixture({ overrides: { [`git/commits/${sha}`]: p => ({ ...p, parents: [{ sha: newer }] }) } }), /唯一父提交/);
  await rejectWith(fixture({ overrides: { [`git/commits/${head}`]: p => ({ ...p, tree: { sha: newer } }) } }), /合入树/);
  await rejectWith(fixture({ kind: 'historic', channel: 'stable', git: {
    [`merge-base --is-ancestor ${sha} ${newer}`]: () => { throw new Error('token=private'); },
  } }), { message: '来源不是当前 main 的祖先，或本地历史不完整。' });
});

test('拒绝非最新运行、过期 PR run、伪造 workflow 或 PR 关联以及复读漂移', async () => {
  const { latestPath, pull } = fixture();
  const mutateLatest = mutate => ({ [latestPath]: mutateRun(mutate) });
  for (const change of [{ status: 'in_progress' }, { id: 402 }, { run_attempt: 2 }, { conclusion: 'failure' },
    { workflow_id: 302 }, { head_sha: newer }, { created_at: '2026-12-28T06:00:00Z' }]) {
    await rejectWith(fixture({ overrides: mutateLatest(row => Object.assign(row, change)) }), /最新成功/);
  }
  await fixture({ overrides: mutateLatest(row => { row.pull_requests = [pull]; }) }).verify();
  await rejectWith(fixture({ overrides: mutateLatest(row => {
    row.pull_requests = [{ ...pull, base: { ...pull.base, sha: newer } }];
  }) }), /最新 Verify 与指定 PR/);
  await rejectWith(fixture({ overrides: { [workflowPath]: w => ({ ...w, path: '.github/workflows/other.yml' }) } }), /启用的 Verify/);
  await rejectWith(fixture({ overrides: mutateLatest((row, n) => { if (n === 2) row.check_suite_id++; }) }), /核对期间/);
  await rejectWith(fixture({ overrides: { [refPath]: (ref, n) => {
    if (n === 2) ref.object.sha = newer;
    return ref;
  } } }), /当前 main/);
  await rejectWith(fixture({ overrides: { [prPath]: (p, n) => {
    if (n === 2) p.merged_at = '2026-12-28T04:05:00Z';
    return p;
  } } }), /核对期间/);
});

test('拒绝非 GitHub Actions app、错 job/PR 轮次、重复检查及任何被跳过的全量作业', async () => {
  await rejectWith(fixture({ overrides: { [prPath]: () => { throw new Error('private=/token'); } } }),
    { message: '无法读取指定 GitHub 仓库的发布门禁记录。' });
  for (const mutate of [p => { p.check_runs[0].app.id++; }, p => { p.check_runs[1].head_sha = newer; },
    p => { p.check_runs[1].details_url = p.check_runs[0].details_url; }, p => { p.check_runs[7].check_suite.id++; },
    p => { p.check_runs[1] = p.check_runs[0]; }, p => { p.check_runs[1].conclusion = 'skipped'; }]) {
    await rejectWith(fixture({ overrides: { [checkPath]: p => { mutate(p); return p; } } }), /GitHub Actions 成功检查/);
  }
  for (const mutate of [p => { p.jobs[1].run_attempt++; }, p => { p.jobs[2].head_sha = newer; },
    p => { p.jobs[2].status = 'queued'; }, p => { p.jobs[2].id = p.jobs[0].id; }, p => { p.jobs[2].name = p.jobs[0].name; },
    p => { p.jobs[3].conclusion = 'skipped'; }, p => { p.jobs.pop(); }, p => { p.jobs[1].check_run_url = p.jobs[0].check_run_url; }]) {
    await rejectWith(fixture({ overrides: { [jobsPath]: p => { mutate(p); return p; } } }), /Verify 作业|完整验证/);
  }
});

test('临时 Git 仓实测 squash 父与树，fake GitHub 之外无网络请求', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'air-channel-gate-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH, HOME: temp, XDG_CONFIG_HOME: temp,
    GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '', GIT_AUTHOR_NAME: 'Gate', GIT_AUTHOR_EMAIL: 'gate@example.invalid',
    GIT_COMMITTER_NAME: 'Gate', GIT_COMMITTER_EMAIL: 'gate@example.invalid',
  };
  const git = (...args) => run('git', ['-C', temp, ...args], { env });
  await git('init', '--initial-branch=main');
  await git('remote', 'add', 'origin', `https://github.com/${defaultRepo}.git`);
  await git('commit', '--allow-empty', '-m', 'base');
  const parent = await git('rev-parse', 'HEAD');
  await writeFile(join(temp, 'product.txt'), 'new build\n');
  await git('add', 'product.txt');
  const codeTree = await git('write-tree');
  const pullHead = await git('commit-tree', codeTree, '-p', parent, '-m', 'PR');
  await git('commit', '-m', 'squash');
  const source = await git('rev-parse', 'HEAD');
  const f = fixture({ fast: true, commits: { base: parent, head: pullHead, sha: source, tree: codeTree },
    realGit: (command, args, options) => run(command, args, { env: { ...options.env, ...env, GIT_CONFIG_GLOBAL: '/dev/null' } }),
  });
  assert.equal((await f.verify({ cwd: temp })).tree, codeTree);
  assert.deepEqual(f.unexpected, []);
});
