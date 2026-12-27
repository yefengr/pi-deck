import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { Client, control, eventually, fixture, subscribe } from '../fixture.mjs';
import { pairAndTalk } from './air-smoke.mjs';

const expectedPath = '/bin:/usr/bin:/usr/sbin:/sbin';
const listeningEvent = '{"event":"host_listening"}';
const extension = `import { existsSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
export default (pi) => {
  pi.on('session_start', () => {
    writeFileSync(join(process.env.PI_CODING_AGENT_DIR, 'worker-check.json'), JSON.stringify({ pid: process.pid,
      controlledPath: process.env.PATH === ${JSON.stringify(expectedPath)}, isolatedHome: homedir() === process.env.PI_AIR_DATA_ROOT,
      dataRoot: process.env.PI_AIR_DATA_ROOT, agentDir: process.env.PI_CODING_AGENT_DIR, attachmentRoot: process.env.PI_AIR_ATTACHMENT_ROOT,
    }), { mode: 0o600 });
  });
  pi.on('session_shutdown', async () => {
    const marker = join(process.env.PI_CODING_AGENT_DIR, 'slow-stop');
    if (existsSync(marker)) return;
    writeFileSync(marker, 'started');
    await delay(7_000);
    writeFileSync(marker, 'completed');
  });
};`;

function pidGone(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { if (error.code !== 'ESRCH') throw error; return true; }
}

async function stopAndCheck(service, pids) {
  await service('stop');
  await eventually(() => pids.every(pidGone), 15_000);
  assert.equal((await service('status')).loaded, false);
}

async function waitForOnlineHost(f, startCount) {
  // 本地 socket 就绪前，CLI status 会回退到 Store.open，可能抢占正在启动的 Host 的独占锁。
  const log = join(f.root, 'logs', 'host.err.log');
  await eventually(() => readFileSync(log, 'utf8').split('\n').filter((line) => line === listeningEvent).length >= startCount);
  await eventually(async () => (await f.cli('status')).relay_online);
}

test('macOS GUI LaunchAgent lifecycle, identity and Owner re-authentication', { timeout: 90_000 }, async (t) => {
  assert.equal(process.platform, 'darwin', 'requires a logged-in macOS GUI user');
  const { uid, homedir } = userInfo();
  const domain = `gui/${uid}`;
  assert.equal(spawnSync('/bin/launchctl', ['print', domain], { stdio: 'ignore' }).status, 0, 'GUI domain must be available');
  const f = await fixture(t, { extension, bin: process.env.AIR_SMOKE_BIN });
  const label = `com.pi-air.host.test-${randomUUID().slice(0, 12)}`;
  const target = `${domain}/${label}`;
  const plist = join(homedir, 'Library', 'LaunchAgents', `${label}.plist`);
  const options = ['--label', label, '--data-dir', f.root, '--agent-dir', f.agentDir];
  const service = (verb, ...args) => f.cli('service', verb, ...options, ...args);
  const path = join(f.scratch, 'worker-input.json');
  writeFileSync(path, JSON.stringify({ PATH: expectedPath }), { mode: 0o600 });
  assert.equal(existsSync(plist), false);
  assert.equal(spawnSync('/bin/launchctl', ['print', target], { stdio: 'ignore' }).status, 113);
  t.diagnostic(`isolated label: ${label}`);
  try {
    await service('install', '--relay', `ws://127.0.0.1:${f.server.port}`, '--worker-env', path);
    assert.deepEqual(JSON.parse(readFileSync(join(f.root, 'worker-env.json'), 'utf8')), { PATH: expectedPath });
    assert.equal(statSync(join(f.root, 'worker-env.json')).mode & 0o777, 0o600);
    assert.equal(spawnSync('/usr/bin/plutil', ['-lint', plist], { stdio: 'ignore' }).status, 0);
    const installed = readFileSync(plist, 'utf8');
    assert.match(installed, /<key>ExitTimeOut<\/key>\s*<integer>70<\/integer>/);
    assert.ok(installed.includes(`<string>HOME=${f.root}</string>`));
    assert.ok(installed.includes(`<string>--data-dir</string>\n    <string>${f.root}</string>`));
    assert.ok(installed.includes(`<string>--agent-dir</string>\n    <string>${f.agentDir}</string>`));
    writeFileSync(plist, installed.replace('<integer>70</integer>', '<integer>20</integer>'));
    assert.equal((await service('status')).installed, true);
    await service('install', '--relay', `ws://127.0.0.1:${f.server.port}`, '--worker-env', path);
    assert.equal(readFileSync(plist, 'utf8'), installed, '既有自有配置须能重新安装为配套期限');
    await service('start');
    const boot = await eventually(async () => {
      const state = await service('status');
      return state.pid ? state : undefined;
    });
    assert.equal(boot.loaded, true);
    await waitForOnlineHost(f, 1);
    const doctor = await f.cli('doctor');
    for (const key of ['identity_ok', 'node_ok', 'sdk_ok', 'git_ok', 'auth_file_configured']) assert.equal(doctor[key], true, key);
    const { who, generation, slot } = await pairAndTalk(f, f.server.port);
    const recovered = (previous) => eventually(() => f.state().slots.find(item => item.slot_id === slot.slot_id &&
      item.session_id === slot.session_id && item.state === 'ready' && item.runtime_instance_id !== previous), 15_000);
    const worker = JSON.parse(readFileSync(join(f.agentDir, 'worker-check.json'), 'utf8'));
    assert.ok(Number.isInteger(worker.pid) && !pidGone(worker.pid));
    assert.equal(worker.controlledPath, true);
    assert.equal(worker.isolatedHome, true);
    assert.equal(worker.dataRoot, f.root);
    assert.equal(worker.agentDir, f.agentDir);
    assert.equal(worker.attachmentRoot, join(f.root, 'attachments'));
    assert.equal(existsSync(join(f.root, '.pi-air')), false);

    await stopAndCheck(service, [boot.pid, worker.pid]);
    assert.equal(readFileSync(join(f.agentDir, 'slow-stop'), 'utf8'), 'completed');
    assert.equal(f.state().slots.find(item => item.slot_id === slot.slot_id).state, 'stopped');
    await service('install', '--relay', `ws://127.0.0.1:${f.server.port}`, '--worker-env', path);
    await service('start');
    const boot2 = await eventually(async () => {
      const state = await service('status');
      return state.pid ? state : undefined;
    });
    assert.notEqual(boot2.pid, boot.pid);
    await waitForOnlineHost(f, 2);
    assert.equal(f.state().deviceId, f.device);
    assert.equal((await f.cli('owners')).length, 1);
    const second = await recovered(slot.runtime_instance_id);
    const reopened = await Client.connect(f.server.port, 'owner', who);
    try {
      const state = await subscribe(reopened, f.device);
      assert.equal(state.online, true);
      assert.notEqual(state.control_runtime_id, generation);
      assert.deepEqual(state.endpoints, [{ endpoint_id: slot.slot_id, runtime_instance_id: second.runtime_instance_id,
        metadata: { name: 'project', working: false } }]);
      const slots = await control(reopened, f, state.control_runtime_id, 'list_slots');
      assert.equal(slots.items[0].state, 'ready');
      assert.equal(f.inputs.length, 1);
    } finally { await reopened.close(); }

    // 对已核对过的隔离作业发 SIGTERM，保留 launchd 注册，验证 KeepAlive 自动重拉。
    assert.equal(spawnSync('/bin/launchctl', ['kill', 'SIGTERM', target], { stdio: 'ignore' }).status, 0);
    const boot3 = await eventually(async () => {
      const state = await service('status');
      return state.pid && state.pid !== boot2.pid ? state : undefined;
    }, 25_000);
    assert.equal(pidGone(boot2.pid), true);
    await waitForOnlineHost(f, 3);
    await recovered(second.runtime_instance_id);
    assert.equal(f.inputs.length, 1);
    assert.equal(f.state().deviceId, f.device);
    assert.equal((await f.cli('owners')).length, 1);

    const logs = readdirSync(f.root, { recursive: true }).filter((name) => name.endsWith('.log'));
    assert.equal(logs.length, 2);
    for (const file of logs) {
      const location = join(f.root, file);
      assert.equal(statSync(dirname(location)).mode & 0o777, 0o700);
      assert.equal(statSync(location).mode & 0o777, 0o600);
      const lines = readFileSync(location, 'utf8').trim().split('\n').filter(Boolean);
      assert.ok(lines.every((line) => /^\{"event":"(?:host_listening|worker_lifecycle_error)"\}$/.test(line)));
    }
    await stopAndCheck(service, [boot3.pid]);
  } finally {
    await service('uninstall');
    assert.equal((await service('status')).installed, false);
    assert.equal(spawnSync('/bin/launchctl', ['print', target], { stdio: 'ignore' }).status, 113);
    assert.equal(existsSync(plist), false);
    assert.equal(existsSync(join(dirname(plist), `.${label}.lock`)), false);
    assert.equal(f.state().deviceId, f.device);
  }
});
