import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyRcHead, verifyRcMerge } from '../lib/air-rc-verify.mjs';

const repository = 'yefengr/pi-deck';
const base = 'b'.repeat(40);
const sha = 'c'.repeat(40);
const other = 'd'.repeat(40);
const merge = 'e'.repeat(40);
const tree = 'f'.repeat(40);
const branch = 'feat/pi-air-rc';
const cwd = '/isolated/rc';
const number = 126;
const workflowPath = 'actions/workflows/verify.yml';
const runsPath = 'actions/workflows/301/runs?event=pull_request&branch=feat%2Fpi-air-rc&per_page=1';
const jobsPath = 'actions/runs/401/attempts/2/jobs?per_page=100';
const checksPath = 'check-suites/501/check-runs?filter=all&per_page=100';
const prPath = `pulls/${number}`;
const basePath = 'git/ref/heads/main';
const headPath = `git/ref/heads/${branch}`;
const mergedCommitPath = `git/commits/${merge}`;
const headCommitPath = `git/commits/${sha}`;
const parentsCmd = 'rev-list --parents -n 1 HEAD';
const treeCmd = 'rev-parse --verify HEAD^{tree}';
const statusCmd = 'status --porcelain=v1 -z --untracked-files=all --ignore-submodules=none';
const configCmd = 'config --null --get-regexp ^remote\\.origin\\.(url|pushurl)$';
const url = `remote.origin.url\nhttps://github.com/${repository}.git\0`;
const pull = { number, state: 'open', draft: false, created_at: '2026-12-27T07:00:00Z' };
const success = { status: 'completed', conclusion: 'success' };
const repo = { id: 201, full_name: repository, fork: false };
const names = [
  'Verify plan', 'Core (ubuntu-24.04)', 'Browser (ubuntu-24.04, e2e-preview)',
  'Browser (ubuntu-24.04, e2e-host)', 'Browser (ubuntu-24.04, app)',
  'Browser (ubuntu-24.04, layout)', 'Browser (ubuntu-24.04, remaining)', 'Verify required',
];

function fixture({ merged = false, api = {}, git = {}, input = {} } = {}) {
  const mergedPull = { state: 'closed', merged: true, merged_at: '2026-12-27T08:00:00Z', merge_commit_sha: merge };
  const pr = { ...pull, ...(merged ? mergedPull : {}), head: { sha, ref: branch, repo }, base: { sha: base, ref: 'main', repo } };
  const id = 401;
  const suite = 501;
  const run = {
    id, workflow_id: 301, check_suite_id: suite, run_attempt: 2, ...success,
    head_sha: sha, head_branch: branch, repository: repo, head_repository: repo, event: 'pull_request',
    created_at: '2026-12-27T07:00:02Z',
    pull_requests: merged ? [] : [{ number, base: pr.base, head: pr.head }],
  };
  const jobs = names.map((name, i) => ({ name, id: 601 + i, run_id: id, run_attempt: 2, head_sha: sha, ...success,
    check_run_url: `https://api.github.com/repos/${repository}/check-runs/${701 + i}` }));
  const checks = jobs.map((job, i) => ({ name: job.name, id: 701 + i, head_sha: sha, ...success,
    app: { id: 15368 }, check_suite: { id: suite }, details_url: `https://github.com/${repository}/actions/runs/${id}/job/${job.id}` }));
  const ref = (name, sha) => ({ ref: `refs/heads/${name}`, object: { type: 'commit', sha } });
  const paths = {
    [prPath]: pr, [basePath]: ref('main', merged ? merge : base),
    ...(merged ? {
      [mergedCommitPath]: { sha: merge, parents: [{ sha: base }], tree: { sha: tree } },
      [headCommitPath]: { sha, tree: { sha: tree } },
    } : { [headPath]: ref(branch, sha) }),
    [workflowPath]: { id: 301, path: '.github/workflows/verify.yml', state: 'active' },
    [runsPath]: { workflow_runs: [run] },
    [jobsPath]: { total_count: jobs.length, jobs },
    [checksPath]: { total_count: checks.length, check_runs: checks },
  };
  const commands = {
    'rev-parse --is-inside-work-tree': 'true', 'rev-parse --show-prefix': '',
    'remote': 'origin', [configCmd]: url, 'remote get-url --all origin': `https://github.com/${repository}.git`,
    'remote get-url --push --all origin': `git@github.com:${repository}.git`,
    'rev-parse --verify HEAD^{commit}': merged ? merge : sha,
    'ls-files -v -z': 'H tracked.txt\0', [statusCmd]: '',
    [`check-ref-format refs/heads/${branch}`]: '',
    ...(merged ? { [parentsCmd]: `${merge} ${base}`, [treeCmd]: tree } : { [`merge-base --is-ancestor ${base} ${sha}`]: '' }),
  };
  const calls = [];
  const unexpected = [];
  const mock = async (cmd, args, options) => {
    let key;
    try {
      if (cmd === 'gh') {
        assert.deepEqual(args.slice(0, 3), ['api', '--hostname', 'github.com']);
        assert.equal(args.length, 4);
        assert.ok(args[3].startsWith(`repos/${repository}/`));
        assert.equal(options.cwd, cwd);
        key = args[3].slice(`repos/${repository}/`.length);
        assert.ok(Object.hasOwn(paths, key), key);
      } else {
        assert.equal(cmd, 'git');
        assert.deepEqual(args.slice(0, 7), ['--no-replace-objects', '-C', cwd, '-c', 'core.fsmonitor=false',
          '-c', 'core.untrackedCache=false']);
        assert.equal(options.env.GIT_ALLOW_PROTOCOL, '');
        assert.equal(options.env.GIT_OPTIONAL_LOCKS, '0');
        assert.equal(options.env.GIT_INDEX_FILE, undefined);
        key = args.slice(7).join(' ');
        assert.ok(Object.hasOwn(commands, key), key);
      }
    } catch (error) {
      unexpected.push(error);
      throw error;
    }
    calls.push(key);
    const overrides = cmd === 'gh' ? api : git;
    const expected = (cmd === 'gh' ? paths : commands)[key];
    const value = Object.hasOwn(overrides, key) ? overrides[key] : expected;
    const result = typeof value === 'function' ? value(structuredClone(expected), calls.filter(call => call === key).length) : value;
    return cmd === 'gh' ? JSON.stringify(result) : result;
  };
  return {
    calls, unexpected,
    run: () => merged ? verifyRcMerge({ number, sha, base, branch, runId: id, attempt: 2, merge, cwd, ...input }, { run: mock }) :
      verifyRcHead({ number, sha, cwd, ...input }, { run: mock }),
  };
}

async function reject(options, expected) {
  const f = fixture(options);
  await assert.rejects(f.run(), expected);
  assert.deepEqual(f.unexpected, []);
  return f.calls;
}

test('从改名前原仓同仓 PR 核对全量 8 作业；前后复读 PR、两端 ref、最新运行和本地状态', async () => {
  const f = fixture();
  assert.deepEqual(await f.run(), { runId: 401, attempt: 2, base, branch });
  assert.deepEqual(f.unexpected, []);
  for (const repeatedly of [prPath, basePath, headPath, runsPath, statusCmd, 'rev-parse --verify HEAD^{commit}']) {
    assert.equal(f.calls.filter(call => call === repeatedly).length, 2, repeatedly);
  }
  for (const once of [workflowPath, jobsPath, checksPath, `merge-base --is-ancestor ${base} ${sha}`]) {
    assert.equal(f.calls.filter(call => call === once).length, 1, once);
  }
});

test('非法 PR 编号、批准 SHA 或路径不触发调用', async () => {
  for (const input of [{ number: '126' }, { number: 0 }, { number: -1 }, { number: 1.2 },
    { sha: sha.toUpperCase() }, { sha: sha.slice(1) }, { sha: '0'.repeat(40) }, { sha: `${sha}\n` }, { cwd: 'relative' }]) {
    assert.deepEqual(await reject({ input }, /正整数 PR 编号/), []);
  }
});

test('拒绝多远端、不同目标、非根目录、不干净索引／工作树及被 Git 隐去的文件', async () => {
  const cases = [
    ['remote', 'origin\nupstream', /只能配置 origin/],
    [configCmd, `${url}remote.origin.url\n\0`, /唯一/],
    [configCmd, `${url}${url}`, /唯一/],
    ['remote get-url --all origin', 'https://github.com/yefengr/pi-air.git', /改名前原仓库 origin/],
    ['remote get-url --all origin', 'https://github.com/yefengr/pi-deck.git\nhttps://github.com/yefengr/pi-deck', /唯一/],
    ['remote get-url --push --all origin', 'git@elsewhere:private-path', /原仓库 origin/],
    ['rev-parse --is-inside-work-tree', 'false', /工作树根目录/],
    ['rev-parse --show-prefix', 'nested/', /工作树根目录/],
    ['rev-parse --verify HEAD^{commit}', other, /本地 HEAD/],
    ['ls-files -v -z', 'H tracked.txt\0S hidden.txt\0', /工作树或索引不干净/],
    ['ls-files -v -z', 'h ignored-via-assume-unchanged.txt\0', /工作树或索引不干净/],
    ...[' M tracked.txt\0', 'M  staged.txt\0', '?? untracked.txt\0', 'UU conflict.txt\0']
      .map(result => [statusCmd, result, /工作树或索引不干净/]),
  ];
  for (const [command, value, expected] of cases) {
    const calls = await reject({ git: { [command]: value } }, expected);
    assert.ok(!calls.includes(prPath), command);
  }
});

test('只取指定的开放非草稿、非 Fast、同仓非 fork PR 和当前两端 ref', async () => {
  for (const mutate of [
    p => { p.number++; }, p => { p.state = 'closed'; }, p => { p.draft = true; },
    p => { p.head.ref = `release/fast-${sha}`; }, p => { p.head.ref = 'main'; },
    p => { p.head.repo = null; }, p => { p.head.repo.fork = true; }, p => { p.head.repo = { ...repo, id: 987 }; },
    p => { p.base.repo.full_name = 'yefengr/pi-air'; }, p => { p.base.ref = 'release'; },
    p => { p.head.sha = other; }, p => { p.base.sha = sha; },
  ]) {
    await reject({ api: { [prPath]: payload => { mutate(payload); return payload; } } }, /改名前原仓库中指向 main/);
  }
  for (const path of [basePath, headPath]) {
    await reject({ api: { [path]: ref => ({ ...ref, object: { type: 'commit', sha: other } }) } }, /远端 main 或 PR 分支/);
  }
  const calls = await reject({ git: { [`merge-base --is-ancestor ${base} ${sha}`]: () => { throw new Error('private'); } } },
    /RC 提交未包含当前远端 main/);
  assert.ok(!calls.includes(runsPath));
});

test('拒绝同名其他 workflow、手动、较旧提交、较旧基线、未绑定 PR 或未完成的最新运行', async () => {
  await reject({ api: { [workflowPath]: { id: 301, path: '.github/workflows/other.yml', state: 'active' } } }, /启用的 Verify 工作流/);
  const runs = overrides => ({ api: { [runsPath]: payload => ({ workflow_runs: [
    { ...payload.workflow_runs[0], ...overrides }, payload.workflow_runs[0],
  ] }) } });
  for (const change of [{ id: 0 }, { workflow_id: 302 }, { head_sha: other }, { head_branch: 'other' },
    { event: 'workflow_dispatch' }, { status: 'in_progress' }, { conclusion: 'cancelled' }, { run_attempt: undefined },
    { created_at: '2026-12-27T06:59:59Z' },
    { repository: { ...repo, full_name: 'yefengr/pi-air' } }, { head_repository: { ...repo, id: 999 } }]) {
    await reject(runs(change), /最新 Verify 运行未成功，或不属于本次批准提交/);
  }
  const recorded = { number, head: { sha, ref: branch, repo }, base: { sha: base, ref: 'main', repo } };
  for (const pull_requests of [undefined, [], [recorded, recorded], [{ ...recorded, number: 1 }],
    [{ ...recorded, base: { ...recorded.base, sha: other } }], [{ ...recorded, head: { ...recorded.head, sha: other } }]]) {
    await reject(runs({ pull_requests }), /未绑定指定 PR、批准 head 和当前 main/);
  }
});

test('拒绝缺失、重复、跳过、来自不同轮次或其他检查来源的同名作业', async () => {
  for (const mutate of [
    p => { p.jobs.pop(); }, p => { p.jobs[7] = p.jobs[0]; }, p => { p.jobs[7].name = 'Not Verify required'; },
    p => { p.jobs[1].conclusion = 'skipped'; }, p => { p.jobs[6].conclusion = 'failure'; },
    p => { p.jobs[7].run_attempt = 1; }, p => { p.jobs[7].run_id++; }, p => { p.jobs[7].head_sha = other; },
    p => { p.jobs[7].check_run_url = p.jobs[0].check_run_url; },
  ]) {
    await reject({ api: { [jobsPath]: p => { mutate(p); return p; } } }, /本轮 Verify/);
  }
  for (const mutate of [
    p => { p.check_runs.pop(); }, p => { p.check_runs[7] = p.check_runs[0]; },
    p => { p.check_runs[2].app.id = 999; }, p => { p.check_runs[7].conclusion = 'skipped'; },
    p => { p.check_runs[7].check_suite.id++; }, p => { p.check_runs[7].head_sha = other; },
    p => { p.check_runs[7].details_url = p.check_runs[6].details_url; },
  ]) {
    await reject({ api: { [checksPath]: p => { mutate(p); return p; } } }, /本轮 Verify/);
  }
});

test('复读期间发现批准提交、基线、运行／attempt 或本地状态变化即停', async () => {
  await reject({ api: { [prPath]: (p, n) => { if (n === 2) p.head.sha = other; return p; } } }, /head 已获批准/);
  await reject({ api: {
    [prPath]: (p, n) => { if (n === 2) p.base.sha = other; return p; },
    [basePath]: (p, n) => { if (n === 2) p.object.sha = other; return p; },
  } }, /检查期间 RC PR 的基线/);
  for (const key of ['id', 'run_attempt', 'check_suite_id']) {
    await reject({ api: { [runsPath]: (p, n) => { if (n === 2) p.workflow_runs[0][key]++; return p; } } }, /运行或轮次已变化/);
  }
  await reject({ git: { [statusCmd]: (_, n) => n === 2 ? '?? added-after-check\0' : '' } }, /工作树或索引不干净/);
});

test('执行器失败不透出路径、响应内容或凭据', async () => {
  const mockError = () => { throw new Error('/private/token=secret'); };
  await reject({ api: { [prPath]: mockError } }, { message: '读取改名前原仓库的 GitHub 门禁信息失败。' });
  await reject({ git: { [statusCmd]: mockError } }, { message: '读取 RC 本地检出失败。' });
});

const association = { number, head: { sha, ref: branch, repo }, base: { sha: base, ref: 'main', repo } };
const mergeRun = (changes, times = [1, 2]) => (payload, n) => ({ workflow_runs: [
  times.includes(n) ? { ...payload.workflow_runs[0], ...changes } : payload.workflow_runs[0],
  payload.workflow_runs[0],
] });

test('已合入门禁允许已删源分支、没有本地旧 head，并复读 GitHub 和本地合入证据', async () => {
  for (const pull_requests of [[], [association]]) {
    const f = fixture({ merged: true, api: { [runsPath]: mergeRun({ pull_requests }) } });
    assert.deepEqual(await f.run(), { runId: 401, attempt: 2, base, branch });
    assert.deepEqual(f.unexpected, []);
    for (const key of [prPath, basePath, mergedCommitPath, headCommitPath, runsPath, parentsCmd, treeCmd, statusCmd]) {
      assert.equal(f.calls.filter(call => call === key).length, 2, key);
    }
    for (const key of [workflowPath, jobsPath, checksPath]) {
      assert.equal(f.calls.filter(call => call === key).length, 1, key);
    }
  }
});

test('拒绝非法合入记录、未合并或不匹配的 GitHub PR，并沿用干净检出门禁', async () => {
  for (const input of [{ number: 0 }, { runId: '401' }, { attempt: 0 }, { attempt: 2.5 }, { merge: sha }, { merge: base },
    { merge: merge.toUpperCase() }, { sha: undefined }, { base: '0'.repeat(40) }, { cwd: 'not-absolute' }, { branch: '' },
    { branch: 'main' }, { branch: 'release/fast-abc' }]) {
    assert.deepEqual(await reject({ merged: true, input }, /合入门禁要求/), []);
  }
  for (const mutate of [
    p => { p.number++; }, p => { p.state = 'open'; }, p => { p.merged = false; }, p => { p.draft = true; },
    p => { p.merged_at = null; }, p => { p.merged_at = '2026-12-27T06:59:59Z'; }, p => { p.created_at = 'invalid'; },
    p => { p.head.sha = other; }, p => { p.head.ref = 'feat/other'; }, p => { p.head.repo = null; },
    p => { p.head.repo.fork = true; }, p => { p.head.repo = { ...repo, id: 999 }; }, p => { p.base.ref = 'other'; },
    p => { p.base.repo.full_name = 'yefengr/pi-air'; }, p => { p.base.sha = other; }, p => { p.merge_commit_sha = other; },
  ]) {
    await reject({ merged: true, api: { [prPath]: p => { mutate(p); return p; } } }, /已合并 RC PR/);
  }
  await reject({ merged: true, git: { 'rev-parse --verify HEAD^{commit}': sha } }, /本地 HEAD/);
  await reject({ merged: true, git: { [statusCmd]: '?? untracked\0' } }, /不干净/);
});

test('只接受当前 main、批准的唯一合入父及三方一致的树', async () => {
  for (const parents of [merge, `${merge} ${other}`, `${merge} ${base} ${sha}`]) {
    await reject({ merged: true, git: { [parentsCmd]: parents } }, /本地 RC 合入提交.*唯一父提交/);
  }
  for (const parents of [[], [{ sha: other }], [{ sha: base }, { sha }]]) {
    await reject({ merged: true, api: { [mergedCommitPath]: commit => ({ ...commit, parents }) } }, /GitHub RC 合入提交.*唯一父提交/);
  }
  await reject({ merged: true, api: { [basePath]: ref => ({ ...ref, object: { ...ref.object, sha: other } }) } }, /远端 main/);
  for (const commitPath of [mergedCommitPath, headCommitPath]) {
    await reject({ merged: true, api: { [commitPath]: commit => ({ ...commit, tree: { sha: other } }) } }, /本地 RC 合入树/);
  }
  await reject({ merged: true, api: { [headCommitPath]: commit => ({ ...commit, sha: other }) } }, /本地 RC 合入树/);
  await reject({ merged: true, git: { [treeCmd]: other } }, /本地 RC 合入树/);
});

test('合入门禁只认同分支最新同轮完整运行、PR 生存期和无冲突关联', async () => {
  for (const change of [{ head_sha: other }, { head_branch: 'other' }, { event: 'workflow_dispatch' }, { conclusion: 'failure' },
    { created_at: '2026-12-27T06:59:59Z' }, { created_at: '2026-12-27T08:00:01Z' }]) {
    await reject({ merged: true, api: { [runsPath]: mergeRun(change) } }, /最新 Verify 运行未成功/);
  }
  for (const change of [{ id: 402 }, { run_attempt: 3 }]) {
    const calls = await reject({ merged: true, api: { [runsPath]: mergeRun(change) } }, /运行或轮次与验收记录不一致/);
    assert.ok(!calls.includes(jobsPath));
  }
  for (const pull_requests of [undefined, null, {}, [association, association], [association, { number: 127 }],
    [{ ...association, number: 127 }], [{ ...association, base: { ...association.base, sha: other } }],
    [{ ...association, head: { ...association.head, repo: { id: 999 } } }]]) {
    await reject({ merged: true, api: { [runsPath]: mergeRun({ pull_requests }) } }, /最新 Verify 未绑定指定 PR/);
  }
  await reject({ merged: true, api: { [jobsPath]: payload => { payload.jobs[0].conclusion = 'skipped'; return payload; } } }, /本轮 Verify/);
  await reject({ merged: true, api: { [checksPath]: payload => { payload.check_runs[0].head_sha = other; return payload; } } }, /本轮 Verify/);
});

test('合入门禁拒绝检查期间的 PR、main、树、最新运行、轮次和本地状态漂移', async () => {
  await reject({ merged: true, api: { [prPath]: (p, n) => n === 2 ? { ...p, merged_at: '2026-12-27T09:00:00Z' } : p } },
    /检查期间 RC PR 的来源或时间已变化/);
  await reject({ merged: true, api: { [basePath]: (ref, n) => n === 2 ? { ...ref, object: { ...ref.object, sha: other } } : ref } }, /远端 main/);
  await reject({ merged: true, git: { [treeCmd]: (t, n) => n === 2 ? other : t } }, /本地 RC 合入树/);
  await reject({ merged: true, git: { [statusCmd]: (_, n) => n === 2 ? '?? added-after-check\0' : '' } }, /不干净/);
  for (const change of [{ id: 402 }, { run_attempt: 3 }, { check_suite_id: 502 }]) {
    await reject({ merged: true, api: { [runsPath]: mergeRun(change, [2]) } }, /检查期间最新 Verify 运行或轮次已变化/);
  }
  await reject({ merged: true, api: { [runsPath]: mergeRun({ head_sha: other }, [2]) } }, /最新 Verify 运行未成功/);
});
