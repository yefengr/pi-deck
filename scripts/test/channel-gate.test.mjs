import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { currentController, verifiedMerge, verifySourceGate } from '../lib/channel-gate.mjs';
import { REPO_ID } from '../lib/channel-repository.mjs';
import { run } from '../lib/release-pr.mjs';
import { sceneIndexPath } from '../lib/verify-ordinary.mjs';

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
const tag = `air-v${promote}`;
const tagPath = `git/ref/tags/${tag}`;
const releasePath = 'releases/801';
const jobsPath = 'actions/runs/401/attempts/1/jobs?per_page=100';
const checkPath = 'check-suites/501/check-runs?filter=all&per_page=100';
const mainRun = { mainRunId: '402', mainAttempt: '2' };
const mainJobsPath = 'actions/runs/402/attempts/2/jobs?per_page=100';
const mainCheckPath = 'check-suites/502/check-runs?filter=all&per_page=100';
const dispatchLatestPath = 'actions/workflows/301/runs?event=workflow_dispatch&branch=main&per_page=1';
const configCmd = 'config --null --get-regexp ^remote\\.origin\\.(url|pushurl)$';
const names = ['Verify plan', 'Verify required', 'Core (ubuntu-24.04)',
  ...['e2e-preview', 'e2e-host', 'app', 'layout', 'remaining'].map(suite => `Browser (ubuntu-24.04, ${suite})`)];
const success = { status: 'completed', conclusion: 'success' };
const diffFor = (path, modes = '100644 100644', status = 'M') => `:${modes} ${base} ${head} ${status}\0${path}\0`;
const quickPath = 'pwa/src/lib/pwa/media-layout.ts';
const links = { ...success, name: 'Check local Markdown links' };
const quick = { ...success, name: 'Run quick checks' };
const requiredChecks = { 'Verify plan': 701, 'Verify required': 702 };

function attemptPayloads(candidate, repo, mode) {
  const { id, run_attempt: attempt, head_sha: runHead, check_suite_id: suite, event, display_title: title } = candidate;
  const dispatch = event === 'workflow_dispatch';
  const jobOffset = (id - 401) * 10;
  const jobs = names.map((name, index) => ({
    ...success, name, head_sha: runHead, id: 601 + jobOffset + index, run_id: id, run_attempt: attempt,
    check_run_url: `https://api.github.com/repos/${repo}/check-runs/${701 + jobOffset + index}`,
    ...(dispatch ? { steps: index === 1 ? [] : [{
      ...success, conclusion: title.startsWith('Verify source ') ? 'success' : 'skipped',
      name: index === 0 ? 'Check historical Markdown links with trusted checker' : 'Confirm historical source checkout',
    }] } : index === 0 ? { steps: mode === 'quick' ? [links, quick] : [links] } : {}),
    ...(mode !== 'full' && index >= 2 ? { conclusion: 'skipped' } : {}),
  }));
  const checks = jobs.map((job, index) => ({
    status: job.status, conclusion: job.conclusion, name: job.name, head_sha: runHead, id: 701 + jobOffset + index,
    app: { id: 15368 }, check_suite: { id: suite }, details_url: `https://github.com/${repo}/actions/runs/${id}/job/${job.id}`,
  }));
  return [{ total_count: jobs.length, jobs }, { total_count: checks.length, check_runs: checks }];
}

function fixture({ kind = 'pr', mode = 'full', oldFast = false, repo = defaultRepo, channel = 'preview', overrides = {}, git = {},
  commits = {}, realGit, attempt = '1', sourceRepo = 'yefengr/pi-deck' } = {}) {
  const source = { base, head, sha, tree, ...commits };
  const historic = kind === 'promotion';
  const dispatch = ['dispatch', 'dispatch-source'].includes(kind);
  const branch = oldFast ? `release/fast-${source.head}` : 'maint/changes';
  const main = commits.main ?? (historic ? newer : source.sha);
  const github = { repo: sourceRepo, sha: source.sha, id: 801, tag, prerelease: true, download: {} };
  const sourceRecord = { version: promote, sha: source.sha, generation: 7, github, builds: {},
    gate: { repo: sourceRepo, channel: 'preview', mode, sha: source.sha, tree: source.tree, pr, head: source.head, base: source.base } };
  const input = { cwd, repo, sha: source.sha, main, channel, ...(historic ? { promote, sourceRecord } :
    { pr, head: source.head, base: source.base, runId: '401', attempt }) };
  const repository = { full_name: repo, id: REPO_ID, fork: false };
  const pull = {
    number: Number(pr), state: 'closed', merged: true, draft: false, merge_commit_sha: source.sha, user: { login: 'yefengr' },
    head: { repo: repository, ref: branch, sha: source.head }, base: { repo: repository, ref: 'main', sha: source.base },
    created_at: '2026-12-28T03:00:00Z', merged_at: '2026-12-28T04:00:00Z',
  };
  const event = dispatch ? 'workflow_dispatch' : 'pull_request';
  const runHead = dispatch ? main : source.head;
  const candidate = {
    id: 401, run_attempt: Number(attempt), check_suite_id: 501, workflow_id: 301, head_sha: runHead,
    event, head_branch: dispatch ? 'main' : branch, repository, head_repository: repository, ...success,
    actor: { login: 'yefengr' }, pull_requests: [], created_at: dispatch ? '2026-12-28T05:00:00Z' : '2026-12-28T03:01:00Z',
    display_title: kind === 'dispatch-source' ? `Verify source ${source.sha}` : 'Verify',
  };
  const [jobs, checks] = attemptPayloads(candidate, repo, oldFast ? 'docs' : mode);
  const supplemental = { ...candidate, id: Number(mainRun.mainRunId), run_attempt: Number(mainRun.mainAttempt), check_suite_id: 502,
    event: 'workflow_dispatch', head_branch: 'main', head_sha: main, created_at: '2026-12-28T05:00:00Z' };
  const [mainJobs, mainChecks] = attemptPayloads(supplemental, repo, 'full');
  const latestPath = `actions/workflows/301/runs?event=${event}&branch=${encodeURIComponent(candidate.head_branch)}&per_page=1`;
  const api = {
    '': repository,
    [refPath]: { ref: 'refs/heads/main', object: { type: 'commit', sha: main } },
    [prPath]: pull,
    [`git/commits/${source.sha}`]: { sha: source.sha, tree: { sha: source.tree }, parents: [{ sha: source.base }] },
    [`git/commits/${source.head}`]: { sha: source.head, tree: { sha: source.tree } },
    ...(historic ? {
      [tagPath]: { ref: `refs/tags/${tag}`, object: { type: 'commit', sha: source.sha } },
      [releasePath]: { id: github.id, name: tag, tag_name: tag, target_commitish: source.sha, prerelease: true, draft: false },
    } : {
      [workflowPath]: { path: '.github/workflows/verify.yml', id: 301, state: 'active' },
      'actions/runs/401': candidate,
      [latestPath]: { workflow_runs: [candidate] },
      [jobsPath.replace('/attempts/1/', `/attempts/${attempt}/`)]: jobs,
      [checkPath]: checks,
      ...(!dispatch ? {
        [`actions/runs/${mainRun.mainRunId}`]: supplemental,
        [dispatchLatestPath]: { workflow_runs: [supplemental] },
        [mainJobsPath]: mainJobs,
        [mainCheckPath]: mainChecks,
      } : {}),
    }),
  };
  const rawDiff = `diff --raw --no-abbrev --no-renames -z --no-ext-diff --no-textconv --ignore-submodules=none --no-relative ${source.base} ${source.sha} --`;
  const indexEntry = `ls-tree -z --full-tree ${source.base} -- ${sceneIndexPath}`;
  const commands = {
    [configCmd]: `remote.origin.url\nhttps://github.com/${repo}.git\0`,
    'remote get-url --all origin': `https://github.com/${repo}.git`,
    'remote get-url --push --all origin': `git@github.com:${repo}.git`,
    [`check-ref-format refs/heads/${branch}`]: '', 'rev-parse HEAD': main,
    [`cat-file -t ${main}`]: 'commit', [`cat-file -t ${source.sha}`]: 'commit',
    [`rev-list --parents -n 1 ${source.sha}`]: `${source.sha} ${source.base}`,
    [`rev-parse --verify ${source.sha}^{tree}`]: source.tree,
    [`merge-base --is-ancestor ${source.sha} ${main}`]: '',
    [rawDiff]: diffFor(mode === 'docs' && !oldFast ? 'README.md' : quickPath),
    [indexEntry]: '', [`cat-file blob ${tree}`]: '[桌面](desktop.png)\n',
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
          const root = `repos/${repo}`;
          assert.ok(args[5] === root || args[5].startsWith(`${root}/`));
          key = args[5].slice(root.length + 1);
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
  return { verify: more => verifySourceGate({ ...input, ...more }, deps), controller: () => currentController(cwd, repo, deps.run),
    merge: () => verifiedMerge({ cwd, repo, sha: source.sha, pr }, deps.run),
    calls, unexpected, latestPath, rawDiff, indexEntry, pull, sourceRecord };
}

test('补验只核对同仓已合 PR 和 squash 双端同树，不生成 CI 结论', async () => {
  const good = fixture();
  assert.deepEqual(await good.merge(), { sha, head, base, main: sha, tree, repo: defaultRepo, pr });
  assert.equal(good.calls.some(key => key.startsWith('actions/')), false);
  for (const overrides of [
    { [prPath]: row => ({ ...row, merged: false }) },
    { [prPath]: row => ({ ...row, head: { ...row.head, repo: { ...row.head.repo, fork: true } } }) },
    { [refPath]: row => ({ ...row, object: { type: 'commit', sha: newer } }) },
    { [`git/commits/${head}`]: row => ({ ...row, tree: { sha: newer } }) },
    { [`git/commits/${sha}`]: row => ({ ...row, parents: [{ sha: base }, { sha: head }] }) },
  ]) {
    const f = fixture({ overrides });
    await assert.rejects(f.merge());
    assert.deepEqual(f.unexpected, []);
  }
});

async function rejectWith(f, message, input) {
  await assert.rejects(f.verify(input), message);
  assert.deepEqual(f.unexpected, []);
}

const mutateRun = mutate => (payload, count) => {
  mutate(payload.workflow_runs[0], count);
  return payload;
};

test('新 Preview 给两个获准仓库的完整 PR 记录固定数字 ID，保留同轮复查', async () => {
  for (const repo of ['yefengr/pi-deck', defaultRepo]) {
    const f = fixture({ repo });
    const result = await f.verify();
    assert.deepEqual(result, {
      repo, repoId: REPO_ID, sha, main: sha, tree, channel: 'preview', pr, head, base, mode: 'full', runId: '401', attempt: '1', event: 'pull_request',
      workflow: '.github/workflows/verify.yml', workflowId: 301, runHeadSha: head, checkSuiteId: 501,
      checks: Object.fromEntries(names.map((name, index) => [name, 701 + index])),
    });
    assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
    assert.deepEqual(f.unexpected, []);
    for (const key of ['', refPath, prPath, f.latestPath, workflowPath, 'remote get-url --push --all origin']) {
      assert.equal(f.calls.filter(call => call === key).length, 2, key);
    }
  }
});

const promotion = options => fixture({ kind: 'promotion', channel: 'stable', ...options });
const amendGate = (f, change) => ({ sourceRecord: { ...f.sourceRecord, gate: { ...f.sourceRecord.gate, ...change } } });
const oldRepo = { full_name: 'yefengr/pi-deck', id: REPO_ID, fork: false };

test('Stable 只查原成功 Preview 的 PR、Tag 和 Release；改名前的证据无需 repoId 或新 CI', async () => {
  for (const [mode, sourceRepo, originalMain, overrides] of [
    ['fast', oldRepo.full_name, newer, {}],
    ['full', oldRepo.full_name, newer, { [prPath]: p => ({ ...p, head: { ...p.head, repo: oldRepo } }) }],
    ['quick', defaultRepo, sha, {}],
  ]) {
    const f = promotion({ mode, sourceRepo, commits: { main: originalMain }, overrides });
    if (sourceRepo === defaultRepo) f.sourceRecord.gate.repoId = REPO_ID;
    const result = await f.verify();
    assert.deepEqual(result, {
      repo: defaultRepo, repoId: REPO_ID, channel: 'stable', sha, main: originalMain, head, base, pr, tree,
      mode: 'promote', promote, promoteGeneration: 7,
    });
    assert.deepEqual(f.unexpected, []);
    assert.ok(!f.calls.some(call => call.startsWith('actions/')));
    for (const key of ['', refPath, prPath, tagPath, releasePath]) assert.equal(f.calls.filter(call => call === key).length, 2, key);
  }
  await rejectWith(fixture({ kind: 'dispatch' }), /直接预发必须/);
  await rejectWith(fixture({ kind: 'dispatch-source' }), /直接预发必须/);
});

test('Stable 直发、夹带本次 PR/CI 或原证据不全直接拒绝，不执行任何命令', async () => {
  const direct = fixture({ channel: 'stable' });
  await rejectWith(direct, /不接受新的 PR 或 CI/);
  assert.deepEqual(direct.calls, []);
  const f = promotion();
  for (const change of [{ pr }, { base }, { head }, { runId: '401' }, { attempt: '1' }, mainRun]) {
    await rejectWith(f, /不接受新的 PR 或 CI/, change);
  }
  for (const change of [{ promote: undefined }, { promote: '1.0.0' }, { sourceRecord: undefined },
    { sourceRecord: { ...f.sourceRecord, sha: newer } }, { sourceRecord: { ...f.sourceRecord, generation: '7' } }]) {
    await rejectWith(f, /晋升须提供/, change);
  }
  for (const change of [{ channel: 'stable' }, { mode: 'docs' }, { repo: 'other/pi-air' }, { repoId: 201 }, { repoId: String(REPO_ID) },
    { repoId: undefined }, { sha: newer }, { tree: 'bad' }, { pr: 126 }, { pr: '0126' }, { base: head }]) {
    await rejectWith(f, /原 Preview 的仓库、PR、树或 GitHub/, amendGate(f, change));
  }
  for (const change of [{ repo: defaultRepo }, { id: '801' }, { tag: 'air-v1.0.0' }, { sha: newer }, { prerelease: false }]) {
    await rejectWith(f, /原 Preview 的仓库、PR、树或 GitHub/, {
      sourceRecord: { ...f.sourceRecord, github: { ...f.sourceRecord.github, ...change } },
    });
  }
  assert.deepEqual(f.calls, []);
});

test('晋升拒绝原 PR、树、Tag、Release 或复读不一致，不以名称和重定向证明同仓', async () => {
  for (const mutate of [p => { p.head.repo = { ...oldRepo, id: 201 }; }, p => { p.base.repo.full_name = 'otro/pi-air'; },
    p => { p.number++; }, p => { p.merge_commit_sha = newer; }, p => { p.head.sha = newer; }, p => { p.base.sha = newer; }]) {
    await rejectWith(promotion({ overrides: { [prPath]: p => { mutate(p); return p; } } }), /来源必须是指定同仓/);
  }
  await rejectWith(promotion({ sourceRepo: defaultRepo, overrides: { [prPath]: p => ({ ...p, head: { ...p.head, repo: oldRepo } }) } }),
    /来源必须是指定同仓/);
  const f = promotion();
  await rejectWith(f, /原 Preview 记录的树/, amendGate(f, { tree: newer }));
  for (const change of [{ ref: 'refs/tags/other' }, { object: { type: 'tag', sha } }, { object: { type: 'commit', sha: newer } }]) {
    await rejectWith(promotion({ overrides: { [tagPath]: ref => ({ ...ref, ...change }) } }), /原 Preview Tag/);
  }
  for (const change of [{ id: 802 }, { name: 'other' }, { tag_name: 'other' }, { target_commitish: newer }, { prerelease: false }, { draft: true }]) {
    await rejectWith(promotion({ overrides: { [releasePath]: (row, n) => n === 2 ? { ...row, ...change } : row } }), /原 Preview Release/);
  }
  await rejectWith(promotion({ overrides: { [releasePath]: () => { throw new Error('private'); } } }), /无法读取指定 GitHub/);
  await rejectWith(promotion({ overrides: { [prPath]: (p, n) => n === 2 ? { ...p, merged_at: '2026-12-28T04:05:00Z' } : p } }),
    /核对期间原 Preview PR/);
});

test('当前控制端校验固定仓库 ID、规范仓名和 HEAD；新 Preview 与晋升同时拒绝身份不符', async () => {
  for (const repo of [oldRepo.full_name, defaultRepo]) {
    const f = fixture({ repo });
    assert.equal(await f.controller(), sha);
    assert.deepEqual(f.unexpected, []);
  }
  for (const change of [{ id: 201 }, { id: String(REPO_ID) }, { full_name: oldRepo.full_name }, { fork: true }]) {
    const overrides = { '': row => ({ ...row, ...change }) };
    const f = fixture({ overrides });
    await assert.rejects(f.controller(), /名称或数字 ID/);
    assert.ok(!f.calls.includes(refPath));
    await rejectWith(f, /名称或数字 ID/);
    await rejectWith(promotion({ overrides }), /名称或数字 ID/);
  }
  await assert.rejects(fixture({ git: { 'rev-parse HEAD': newer } }).controller(), /当前 main/);
  await rejectWith(fixture({ overrides: { '': (row, n) => n === 2 ? { ...row, id: 201 } : row } }), /名称或数字 ID/);
});

const onlyPlanAndRequired = row => ({ total_count: 2, jobs: row.jobs.slice(0, 2) });
const withSteps = steps => jobs => {
  jobs.jobs[0].steps = steps;
  return jobs;
};

test('Preview Quick 只接受同仓维护者首轮的唯一成功 Quick 与链接步骤', async () => {
  for (const repo of ['yefengr/pi-deck', defaultRepo]) {
    const f = fixture({ mode: 'quick', repo, overrides: { [jobsPath]: onlyPlanAndRequired } });
    const result = await f.verify();
    assert.equal(result.mode, 'quick');
    assert.deepEqual(result.checks, requiredChecks);
    assert.ok(!Object.hasOwn(result, 'docs'));
    assert.deepEqual(f.unexpected, []);
    await rejectWith(fixture({ oldFast: true, repo }), /差异的 Quick\/docs 范围/);
  }
  const f = fixture({ mode: 'quick' });
  await rejectWith(fixture({ mode: 'quick', attempt: '2' }), /Preview 的首轮 PR/);
  await rejectWith(fixture({ mode: 'quick', overrides: { [prPath]: p => ({ ...p, user: { login: 'other' } }) } }), /维护者创建并触发/);
  await rejectWith(fixture({ mode: 'quick', overrides: {
    [f.latestPath]: mutateRun(row => { row.actor.login = 'other'; }),
  } }), /维护者创建并触发/);
  await rejectWith(fixture({ mode: 'quick', overrides: {
    [f.latestPath]: mutateRun((row, n) => { if (n === 2) row.actor.login = 'other'; }),
  } }), /核对期间/);
  for (const steps of [[quick], [links, links, quick], [{ ...links, conclusion: 'skipped' }, quick]]) {
    await rejectWith(fixture({ mode: 'quick', overrides: { [jobsPath]: withSteps(steps) } }), /唯一成功的 Markdown/);
  }
  for (const steps of [[links, quick, quick], [links, { ...quick, conclusion: 'failure' }], [links, { ...quick, status: 'in_progress' }]]) {
    await rejectWith(fixture({ mode: 'quick', overrides: { [jobsPath]: withSteps(steps) } }), /唯一成功的 Run quick checks/);
  }
  for (const steps of [[links], [links, { ...quick, conclusion: 'skipped' }]]) {
    await rejectWith(fixture({ mode: 'quick', overrides: { [jobsPath]: withSteps(steps) } }), /差异的 Quick\/docs 范围/);
  }
});

test('用 squash 完整差异复算 Quick；业务和登记复拍可同行，高风险、改名和异常模式不可', async () => {
  const { rawDiff, indexEntry } = fixture();
  const verifyDiff = (diff, entry = '') => fixture({ mode: 'quick', git: { [rawDiff]: diff, [indexEntry]: entry } });
  const scene = diffFor('docs/assets/pwa-scenes/desktop.png');
  const indexed = `100644 blob ${tree}\t${sceneIndexPath}\0`;
  const quickDiff = diffFor(quickPath) + diffFor('pwa/src/components/pwa/media-reader.tsx') + diffFor('README.md');
  assert.equal((await verifyDiff(quickDiff + scene, indexed).verify()).mode, 'quick');
  for (const diff of ['bad\0', diffFor('README.md'), diffFor('pwa/src/app/sw.ts'), diffFor('pwa/src/lib/ui/appearance.ts'),
    diffFor(quickPath) + diffFor('packages/protocol/src/index.ts'), quickDiff + diffFor('host/docs/guide.md'),
    quickDiff + scene, quickDiff + diffFor(quickPath, '100644 100755', 'M'),
    quickDiff + diffFor(quickPath, '100644 000000', 'D') + diffFor('pwa/src/lib/pwa/media-new.ts', '000000 100644', 'A')]) {
    await rejectWith(verifyDiff(diff), /差异的 Quick\/docs 范围/);
  }
  for (const entry of [indexed.replace('100644', '120000'), indexed.replace('100644', '100755')]) {
    const f = verifyDiff(quickDiff + scene, entry);
    await rejectWith(f, /差异的 Quick\/docs 范围/);
    assert.ok(!f.calls.includes(`cat-file blob ${tree}`));
  }
});

test('末次 docs 只在单独绑定 main 完整补验时放行；摘要分别记录两个轮次', async () => {
  const f = fixture({ mode: 'docs', overrides: { [jobsPath]: withSteps([links, { ...quick, conclusion: 'skipped' }]) } });
  const { docs, ...effective } = await f.verify(mainRun);
  assert.deepEqual(docs, { mode: 'docs', runId: '401', attempt: '1', event: 'pull_request', runHeadSha: head, checkSuiteId: 501,
    checks: requiredChecks });
  assert.deepEqual(effective, {
    repo: defaultRepo, repoId: REPO_ID, channel: 'preview', sha, main: sha, tree, pr, head, base, workflow: '.github/workflows/verify.yml', workflowId: 301,
    mode: 'full', runId: '402', attempt: '2', event: 'workflow_dispatch', runHeadSha: sha, workflowSha: sha, checkSuiteId: 502,
    checks: Object.fromEntries(names.map((name, index) => [name, 711 + index])),
  });
  assert.deepEqual(f.unexpected, []);
  for (const key of [f.latestPath, dispatchLatestPath, workflowPath, prPath, refPath]) assert.equal(f.calls.filter(call => call === key).length, 2, key);

  await rejectWith(fixture({ mode: 'docs' }), /须另绑当前 main/);
  await rejectWith(fixture({ mode: 'docs', attempt: '2' }), /Preview 的首轮 PR/, mainRun);
  const full = fixture({ git: { [f.rawDiff]: diffFor('README.md') } });
  assert.equal((await full.verify()).mode, 'full');
  assert.ok(!full.calls.includes(f.rawDiff));
});

test('拒绝 docs 补验成为代码 PR、失败 PR、历史检出或不完整手动轮次的兜底', async () => {
  for (const mode of ['full', 'quick']) {
    const f = fixture({ mode });
    await rejectWith(f, /只有末次 docs/, mainRun);
    assert.ok(!f.calls.includes('actions/runs/402'));
  }
  const { latestPath, rawDiff } = fixture();
  for (const [options, error] of [
    [{ git: { [rawDiff]: diffFor(quickPath) } }, /差异的 Quick\/docs 范围/],
    [{ overrides: { [jobsPath]: withSteps([]) } }, /唯一成功的 Markdown/],
    [{ overrides: { [jobsPath]: withSteps([links, quick]) } }, /差异的 Quick\/docs 范围/],
    [{ overrides: { [latestPath]: mutateRun(row => { row.conclusion = 'failure'; }) } }, /最新成功/],
  ]) {
    const f = fixture({ mode: 'docs', ...options });
    await rejectWith(f, error, mainRun);
    assert.ok(!f.calls.includes('actions/runs/402'));
  }
  for (const change of [{ id: 403 }, { run_attempt: 3 }, { created_at: '2026-12-28T03:59:59Z' },
    { head_sha: head }, { head_branch: 'not-main' }, { head_repository: { full_name: defaultRepo, id: 99, fork: false } }, { conclusion: 'failure' }]) {
    await rejectWith(fixture({ mode: 'docs', overrides: {
      [dispatchLatestPath]: mutateRun(row => Object.assign(row, change)),
    } }), /最新成功/, mainRun);
  }
  await rejectWith(fixture({ mode: 'docs', overrides: {
    [dispatchLatestPath]: mutateRun(row => { row.display_title = `Verify source ${sha}`; }),
  } }), /不指定 source_sha/, mainRun);
  await rejectWith(fixture({ mode: 'docs', overrides: {
    [mainJobsPath]: p => { p.jobs[2].steps[0].conclusion = 'success'; return p; },
  } }), /没有按运行名实际检出/, mainRun);
  await rejectWith(fixture({ mode: 'docs', overrides: { [mainJobsPath]: onlyPlanAndRequired } }), /需要完整 Verify/, mainRun);
  await rejectWith(fixture({ mode: 'docs', overrides: {
    [mainCheckPath]: p => { p.check_runs[0].app.id++; return p; },
  } }), /GitHub Actions 成功检查/, mainRun);
  for (const path of [latestPath, dispatchLatestPath]) {
    await rejectWith(fixture({ mode: 'docs', overrides: {
      [path]: mutateRun((row, n) => { if (n === 2) row.check_suite_id++; }),
    } }), /核对期间/, mainRun);
  }
});

test('非法仓库、编号、SHA、晋升记录或历史直接发布不执行任何命令', async () => {
  for (const input of [{ repo: 'other/pi-air' }, { repo: 'yefengr/pi-deck', channel: 'stable' }, { cwd: 'relative' },
    { head: `${head}\n` }, { sha: '0'.repeat(40) }, { base: sha }, { runId: 401 }, { pr: '0126' },
    { attempt: '0' }, { attempt: '2.5' }, { runId: '9007199254740992' }, { promote }, { main: newer }]) {
    const f = fixture();
    await rejectWith(f, /发布门禁需要|Preview 只接受/, input);
    assert.deepEqual(f.calls, []);
  }
  for (const input of [{ mainRunId: '402' }, { mainAttempt: '2' }, { ...mainRun, mainRunId: 402 }, { ...mainRun, mainAttempt: '02' }]) {
    const f = fixture();
    await rejectWith(f, /只有 Preview 末次 docs/, input);
    assert.deepEqual(f.calls, []);
  }
  await rejectWith(fixture(), /不接受晋升来源/, { sourceRecord: promotion().sourceRecord });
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
  await rejectWith(promotion({ git: {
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

test('同树核对从 GitHub 批准 head 读取可选计时，不用 squash 提交的时间', async () => {
  const date = '2026-12-28T03:01:04Z';
  for (const [headDate, expected] of [[date, Date.parse(date)], ['invalid', undefined]]) {
    const f = fixture({ overrides: {
      [`git/commits/${head}`]: row => ({ ...row, committer: { date: headDate } }),
      [`git/commits/${sha}`]: row => ({ ...row, committer: { date: '2026-12-28T04:00:00Z' } }),
    } });
    const result = await f.verify();
    assert.equal(result.headAt, expected);
    assert.equal(Object.hasOwn(result, 'headAt'), expected !== undefined);
  }
});

test('临时 Git 仓实测 squash 父、同树及 base 登记复拍，fake GitHub 之外无网络请求', async t => {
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
  const sceneDir = join(temp, 'docs/assets/pwa-scenes');
  await mkdir(sceneDir, { recursive: true });
  await writeFile(join(temp, sceneIndexPath), '[桌面](desktop.png)\n');
  await writeFile(join(sceneDir, 'desktop.png'), 'original image\n');
  await git('add', 'docs');
  await git('commit', '-m', 'base');
  const parent = await git('rev-parse', 'HEAD');
  await writeFile(join(sceneDir, 'desktop.png'), 'new image\n');
  await git('add', 'docs');
  const codeTree = await git('write-tree');
  const pullHead = await git('commit-tree', codeTree, '-p', parent, '-m', 'PR');
  await git('commit', '-m', 'squash');
  const source = await git('rev-parse', 'HEAD');
  const realGit = (command, args, options) => run(command, args, { env: { ...options.env, ...env, GIT_CONFIG_GLOBAL: '/dev/null' } });
  const commits = { base: parent, head: pullHead, sha: source, tree: codeTree };
  const preview = fixture({ mode: 'quick', commits, realGit });
  assert.equal((await preview.verify({ cwd: temp })).tree, codeTree);
  assert.deepEqual(preview.unexpected, []);

  await git('commit', '--allow-empty', '-m', 'newer main');
  const main = await git('rev-parse', 'HEAD');
  const historic = promotion({ commits: { ...commits, main }, realGit });
  assert.equal((await historic.verify({ cwd: temp })).sha, source);
  assert.deepEqual(historic.unexpected, []);
  await rejectWith(promotion({ commits: { ...commits, main: parent }, realGit }), /不是当前 main 的祖先/, { cwd: temp });
});
