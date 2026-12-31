import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { Replacement } from '../dist/daemon/worktree-transfer-files.js';
import { TransferJournal } from '../dist/daemon/worktree-transfer-journal.js';
import { fixture, open, ownerId } from './worktree-transfer-fixture.mjs';

const text = path => readFileSync(path, 'utf8');
const setup = t => open(fixture(t), t);
const originals = w => {
  assert.equal(text(join(w.cwd, 'first')), 'private draft');
  assert.equal(text(join(w.cwd, 'second')), 'new file');
};

for (const phase of ['writing', 'cleaning']) {
  test(`第二项 ${phase} 故障：不丢原稿、不重投，接收后失败可按编号恢复`, async t => {
    const w = setup(t);
    const apply = Replacement.prototype.apply;
    t.mock.method(Replacement.prototype, 'apply', function () {
      if (this.site.path === join(phase === 'writing' ? w.target : w.cwd, 'second')) throw new Error(w.cwd);
      return apply.call(this);
    });
    const id = randomUUID();
    const result = await w.call(w.request, id);
    const accepted = phase === 'cleaning';
    assert.equal(result.details.accepted, accepted || undefined, result.text);
    assert.equal(result.details.transfer.cleaned, false);
    assert.ok(!JSON.stringify(result).includes(w.root));
    originals(w);
    const batch = join(w.transfers, result.details.transfer.batch);
    if (accepted) {
      assert.match(result.text, /已接收，来源待核对/);
      assert.equal(text(join(batch, '0.bin')), 'private draft');
      assert.equal(text(join(batch, '1.bin')), 'new file');
      assert.equal(statSync(join(batch, '1.bin')).mode & 0o777, 0o600);
      assert.equal(statSync(batch).mode & 0o777, 0o700);
    }
    const listing = await w.call({ action: 'list' });
    assert.equal(listing.details.pending_transfers.length, 2);
    assert.ok(!listing.text.includes('private draft') && !listing.text.includes(w.root));
    assert.equal((await w.service.list(ownerId, w.source.slot.project_id)).pending_transfers, undefined);
    await w.call(w.request, id);
    await w.call({ ...w.request, moveFiles: ['first'] }, id);
    assert.equal(w.source.deliveries, Number(accepted));
    assert.equal(w.source.starts, Number(accepted));
    originals(w);
  });
}

for (const fault of ['startup', 'before-send', 'reject', 'timeout', 'cancel', 'backup']) {
  test(`交接中断 ${fault}：主区完整保留，送达未知不当作拒收或成功`, async t => {
    const w = setup(t);
    const fail = () => { throw new Error(w.root); };
    if (fault === 'startup') w.source.start = fail;
    if (fault === 'before-send') w.source.start = async () => {
      writeFileSync(join(w.target, 'second'), 'startup replacement');
      return { session_id: randomUUID() };
    };
    if (fault === 'timeout') w.source.deliver = fail;
    if (fault === 'reject') w.source.deliver = async () => false;
    if (fault === 'cancel') w.source.deliver = async () => { w.cancel.abort(); return true; };
    if (fault === 'backup') t.mock.method(TransferJournal.prototype, 'backup', fail);
    const reply = await w.call();
    originals(w);
    assert.equal(reply.details.transfer.written, true, reply.text);
    assert.equal(reply.details.transfer.cleaned, false);
    assert.ok(!reply.text.includes(w.root));
    if (fault === 'timeout') assert.match(reply.text, /送达结果未知/);
    if (fault === 'reject') assert.equal(reply.details.accepted, false);
    if (fault === 'cancel' || fault === 'backup') assert.match(reply.text, /已接收，来源待核对/);
    if (fault === 'before-send' || fault === 'startup') assert.equal(w.source.deliveries, 0);
  });
}

for (const action of ['edit', 'replace', 'missing', 'link', 'stage', 'commit', 'source-head', 'source-stage', 'source-replace']) {
  test(`子会话接收后 ${action}：只放行普通编辑和原子换稿`, async t => {
    const w = setup(t);
    const path = join(w.target, 'first');
    w.source.deliver = async () => {
      if (action === 'missing' || action === 'link') rmSync(path);
      if (action === 'link') symlinkSync(join(w.cwd, 'first'), path);
      if (action === 'edit') writeFileSync(path, 'child');
      if (action === 'replace' || action === 'source-replace') {
        const dir = action === 'replace' ? w.target : w.cwd;
        writeFileSync(join(dir, 'tmp'), action === 'replace' ? 'child' : 'private draft');
        renameSync(join(dir, 'tmp'), join(dir, 'first'));
      }
      if (action === 'stage' || action === 'source-stage') w.git(action === 'stage' ? w.target : w.cwd, 'add', 'first');
      if (action === 'commit' || action === 'source-head') w.git(action === 'commit' ? w.target : w.cwd, 'commit', '--allow-empty', '-qm', 'change');
      return true;
    };
    const receipt = await w.call();
    assert.equal(receipt.details.accepted, true, receipt.text);
    if (action === 'edit' || action === 'replace') {
      assert.equal(receipt.details.transfer.cleaned, true, receipt.text);
      assert.equal(text(path), 'child');
      assert.equal(text(join(w.cwd, 'first')), 'baseline');
      assert.equal(existsSync(join(w.cwd, 'second')), false);
      assert.deepEqual(readdirSync(w.transfers), []);
    } else {
      assert.match(receipt.text, /已接收，来源待核对/);
      originals(w);
    }
  });
}

test('仅可执行位、字面路径、setup 无关产物和成功后重复请求', async t => {
  const w = setup(t);
  writeFileSync(join(w.cwd, 'first'), 'baseline');
  chmodSync(join(w.cwd, 'first'), 0o751);
  writeFileSync(join(w.cwd, '[a]*'), 'literal');
  w.request.moveFiles.push('[a]*');
  w.hook('echo ok > generated');
  const id = randomUUID();
  const result = await w.call(w.request, id);
  assert.equal(result.details.transfer.cleaned, true, result.text);
  assert.equal(statSync(join(w.target, 'first')).mode & 0o777, 0o751);
  assert.equal(statSync(join(w.cwd, 'first')).mode & 0o777, 0o666 & ~process.umask());
  assert.equal(text(join(w.target, '[a]*')), 'literal');
  assert.equal(text(join(w.target, '..', 'generated')), 'ok\n');
  writeFileSync(join(w.cwd, 'second'), 'next');
  const duplicate = await w.call(w.request, id);
  assert.match(duplicate.text, /原请求.*未重复执行.*worktree_list/);
  assert.doesNotMatch(duplicate.text, /来源未清理|未投递任务/);
  assert.equal(text(join(w.cwd, 'second')), 'next');
  assert.equal(w.source.deliveries, 1);
});

for (const collision of ['echo collision > app/second', 'echo collision > app/first', 'git commit --allow-empty -qm drift',
  'echo second > app/.gitignore', 'ln -s app/first AGENTS.md', 'ln -s first app/AGENTS.md', 'mkdir -p .pi; echo \'{"extensions":["../app/first"]}\' > .pi/settings.json', 'exit 2']) {
  test(`setup 影响所选路径或基线时整批拒绝：${collision}`, async t => {
    const w = setup(t);
    w.hook(collision);
    const result = await w.call();
    originals(w);
    assert.equal(w.source.starts, 0, result.text);
    assert.ok(existsSync(w.target));
    assert.equal(text(join(w.target, 'first')), collision.endsWith('app/first') ? 'collision\n' : 'baseline');
  });
}

test('项目与仓库根之间的祖先指令也不能链接到移交稿', async t => {
  const w = setup(t);
  const nested = join(w.cwd, 'nested');
  mkdirSync(nested);
  writeFileSync(join(nested, 'plan'), 'baseline');
  w.git(w.cwd, 'add', 'nested/plan');
  w.git(w.cwd, 'commit', '-qm', 'nested');
  writeFileSync(join(nested, 'plan'), 'new draft');
  const { dev, ino } = statSync(nested, { bigint: true });
  w.store.update(state => Object.assign(state.projects[0], { cwd: nested, ino: String(ino), dev: String(dev) }));
  w.hook('ln -s nested/plan app/CLAUDE.md');
  const result = await w.call({ ...w.request, moveFiles: ['plan'] });
  assert.equal(w.source.starts, 0, result.text);
  assert.equal(text(join(w.target, 'nested', 'plan')), 'baseline');
  assert.equal(text(join(nested, 'plan')), 'new draft');
});

test('并发写入抢占已移走的来源路径：不覆盖新内容，其他项恢复，保留临时原件和私有备份', async t => {
  const w = setup(t);
  const apply = Replacement.prototype.apply;
  t.mock.method(Replacement.prototype, 'apply', function () {
    apply.call(this);
    if (this.site.path === join(w.cwd, 'second')) writeFileSync(this.site.path, 'concurrent', { flag: 'wx' });
  });
  const result = await w.call();
  assert.match(result.text, /已接收，来源待核对/);
  assert.equal(text(join(w.cwd, 'second')), 'concurrent');
  assert.equal(text(join(w.cwd, 'first')), 'private draft');
  const batch = join(w.transfers, result.details.transfer.batch);
  const entry = JSON.parse(text(join(batch, 'manifest.json'))).files[1];
  assert.equal(text(join(w.cwd, entry.sourceTemp, 'old')), 'new file');
  assert.equal(text(join(batch, '1.bin')), 'new file');
});

test('清理进程 SIGKILL 后重开 Store 和受管列表：不依赖目标存在，不重放，备份可安全另存', async t => {
  const root = fixture(t);
  const id = randomUUID();
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { open } from ${JSON.stringify(new URL('./worktree-transfer-fixture.mjs', import.meta.url))};
    import { Replacement } from ${JSON.stringify(new URL('../dist/daemon/worktree-transfer-files.js', import.meta.url))};
    const w = open(process.env.HOME);
    const apply = Replacement.prototype.apply;
    Replacement.prototype.apply = function () {
      apply.call(this);
      if (this.site.path === w.cwd + '/first') process.kill(process.pid, 'SIGKILL');
    };
    await w.call(w.request, '${id}');
  `], { env: { HOME: root, PATH: process.env.PATH }, timeout: 30000, encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const w = open(root, t);
  renameSync(join(root, 'worktrees', 'review'), join(root, 'unavailable'));
  const list = async () => (await w.call({ action: 'list' })).details.pending_transfers;
  const reports = await list();
  assert.equal(reports.length, 2);
  assert.partialDeepStrictEqual(reports[0], { path: 'first', phase: 'cleaning', step: 'cleaning', backup: '备份已核验' });
  assert.match(reports[0].source, /与基线一致.*临时原稿/);
  assert.match(reports[0].target, /不可确认/);
  const dir = join(w.transfers, reports[0].batch);
  const manifest = JSON.parse(text(join(dir, 'manifest.json')));
  const dest = join(root, 'recovered');
  mkdirSync(dest, { mode: 0o700 });
  manifest.files.forEach((file, i) => {
    const path = join(dest, file.path);
    writeFileSync(path, readFileSync(join(dir, `${i}.bin`)), { flag: 'wx', mode: 0o600 });
    chmodSync(path, file.mode);
  });
  originals({ cwd: dest });
  await w.call(w.request, id);
  assert.deepEqual(await list(), reports);
  assert.equal(w.source.starts, 0);
  assert.equal(text(join(w.cwd, 'first')), 'baseline');
  assert.equal(text(join(w.cwd, 'second')), 'new file');
});
