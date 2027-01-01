import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { dockerAdapter } from '../lib/channel-docker.mjs';
import { chmod } from 'node:fs/promises';
import { planChannel } from '../lib/channel-plan.mjs';
import { previewEvidence, stableEvidence } from './channel-evidence-fixture.mjs';
import { activateJob, deploymentInfo, findPreview, inspectPromotion, reserveJob } from '../lib/channel-remote.mjs';
import { channelReceipt } from '../lib/channel-transaction.mjs';
import { fileSummary } from '../lib/channel-mac-format.mjs';

const REVISION = 'd81c75a6c8862fe669f1743c696a8cdbc56ac005';
const PWA = '1'.repeat(64);
const RELAY = '2'.repeat(64);
const NETWORK = 'pi-air-channels_default';
const SITE_NAME = 'pi-air-channels-site';
const TRIAL_NAME = 'pi-air-channels-trial';
const SITE = 'https://air.yefengr.cn';
const HTML = '<meta name="pi-air-default-relay-url" content="wss://air-relay.yefengr.cn" />\n' +
  '<script src="/assets/rc2.js"></script><link href="/startup/dark-100x200.png">\n';
const SHA = createHash('sha256').update(HTML).digest('hex');
const SITE_IMAGE = `sha256:${'a'.repeat(64)}`;
const relayName = id => `pi-air-channels-air-relay-${id}`;
const relayImage = id => `sha256:${String(id + 2).repeat(64)}`;
const relayPin = (root, id) => join(root, 'private', 'channel-docker', `relay-${id}.id`);
const rootLabel = 'io.pi-air.channels.root';
const imageLabel = 'io.pi-air.channels.image';
const port = (inside, outside) => ({ [`${inside}/tcp`]: [{ HostIp: '127.0.0.1', HostPort: String(outside) }] });

function legacy(service, container, portNumber, image) {
  const ref = `pi-air-local/pi-air-${service}-production:1.0.0-rc.2-${REVISION}`;
  return { Id: container, Name: `/pi-air-${service}`, Image: image, Config: { Image: ref,
    Env: service === 'pwa' ? ['PI_AIR_DEFAULT_RELAY_URL=wss://air-relay.yefengr.cn'] : [],
    Labels: { 'com.docker.compose.project': 'pi-air', 'com.docker.compose.service': service } },
  HostConfig: { PortBindings: port(3000, portNumber) }, NetworkSettings: { Ports: port(3000, portNumber) } };
}

function setRunning(c, running) {
  c.State = { Running: running, Status: running ? 'running' : 'exited', Health: { Status: 'healthy' } };
  c.NetworkSettings.Ports = running ? c.HostConfig.PortBindings : {};
}

async function file(path, bytes) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes);
}

async function fixture(t) {
  const base = await mkdtemp(join(await realpath(tmpdir()), 'air-docker-adapter-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'root with spaces $');
  const containers = new Map([
    ['pi-air-pwa', legacy('pwa', PWA, 13201, `sha256:${'c'.repeat(64)}`)],
    ['pi-air-relay', legacy('relay', RELAY, 13200, `sha256:${'d'.repeat(64)}`)],
  ]);
  const images = new Map([...containers.values()].map(c => [c.Image, { Id: c.Image, Config: { Labels: {
    'org.opencontainers.image.revision': REVISION } }, RepoTags: [c.Config.Image] }]));
  const trace = [];
  let net;
  let next = 5;
  const inject = { wrongRevision: false, wrongLoadedImage: false, link: false, failPublic: false, foreignNetwork: false, rejectReload: false,
    failRetiredProbe: false, failRelayCreate: false, failRelayRemove: false, failImageList: false, failImageRemove: false };
  for (const c of containers.values()) setRunning(c, true);
  const ctx = (generation, previous = null) => ({ root, stage: join(root, `candidate-${generation}`), previous,
    initialize: !previous, catalog: { generation, builds: { relay: [{ id: generation, imageSha256: relayImage(generation).slice(7) }] } },
    plan: { components: { relay: { action: 'build', id: generation } } }, evidence: {
      authorized: true, site: SITE, siteImage: SITE_IMAGE, legacyHtmlSha256: SHA,
    } });

  async function stage(value) {
    await mkdir(join(root, 'web'), { recursive: true });
    await mkdir(join(root, 'private'), { recursive: true });
    await file(join(value.stage, 'shell/index.html'), `<script>\nwindow.__PI_AIR_LEGACY_HTML__=${JSON.stringify(HTML)
      .replaceAll('<', '\\u003c')};\n</script>`);
    await file(join(value.stage, 'relay.tar'), relayImage(value.catalog.generation));
    if (value.initialize) await file(join(value.stage, 'site.tar'), SITE_IMAGE);
    return value;
  }

  async function exec(args) {
    const [kind, op, arg] = args;
    const record = text => trace.push(text);
    const byId = id => [...containers.values()].find(c => c.Id === id);
    if (kind === 'network') {
      if (op === 'ls') return net ? `${net.Id} ${net.Name}\n` : '';
      assert.equal(op, 'inspect');
      assert.equal(net.Id, arg);
      net.Containers = Object.fromEntries([...containers.values()].filter(c => c.State.Running && c.NetworkSettings.Networks)
        .map(c => [c.Id, { Name: c.Name.slice(1) }]));
      if (inject.foreignNetwork) net.Containers['f'.repeat(64)] = { Name: 'another-project' };
      return JSON.stringify([net]);
    }
    if (kind === 'image') {
      if (op === 'ls') {
        if (inject.failImageList) throw new Error('daemon unavailable');
        return [...images.keys()].join('\n');
      }
      if (op === 'load') {
        const image = await readFile(args[3], 'utf8');
        const build = Number(image[7]) - 2;
        record(`load:${image}`);
        if (!inject.wrongLoadedImage) images.set(image, { Id: image, RepoTags: [], RepoDigests: null,
          Config: { Env: image === SITE_IMAGE ? [] : [`PI_AIR_RELAY_BUILD=${build}`], Labels: null } });
        return '';
      }
      if (op === 'rm') {
        const image = args.at(-1);
        assert.deepEqual(args, ['image', 'rm', '--no-prune', image]);
        const build = Number(image[7]) - 2;
        assert.ok(images.has(image));
        assert.equal(await readFile(relayPin(root, build), 'utf8'), image);
        assert.ok(![...containers.values()].some(container => container.Image === image));
        if (inject.failImageRemove) throw new Error('daemon refused image removal');
        images.delete(image);
        record(`image-rm:${image}`);
        return '';
      }
      assert.equal(op, 'inspect');
      const image = images.get(arg) ?? [...images.values()].find(value => value.RepoTags?.includes(arg));
      if (!image) throw new Error('missing image');
      if (inject.wrongRevision && image.Config?.Labels) {
        return JSON.stringify([{ ...image, Config: { Labels: { 'org.opencontainers.image.revision': 'bad' } } }]);
      }
      return JSON.stringify([image]);
    }
    if (kind === 'compose') {
      assert.ok(args.includes('pi-air-channels') && args.includes('--no-recreate') && !args.includes('down'));
      const spec = JSON.parse(await readFile(args[args.indexOf('--file') + 1], 'utf8'), (_key, value) =>
        typeof value === 'string' ? value.replaceAll('$$', '$') : value);
      const service = args.at(-1);
      const def = spec.services[service];
      assert.equal(def.pull_policy, 'never');
      assert.equal(def.labels[rootLabel], root);
      assert.equal(def.labels[imageLabel], def.image);
      assert.ok(images.has(def.image));
      assert.equal(spec.networks.default.name, NETWORK);
      assert.equal(spec.networks.default.labels[rootLabel], root);
      net ??= { Id: '9'.repeat(64), Name: NETWORK, Scope: 'local', Driver: 'bridge', Labels: {
        'com.docker.compose.project': 'pi-air-channels', 'com.docker.compose.network': 'default', [rootLabel]: root,
      } };
      const relay = service.startsWith('air-relay-');
      if (relay && inject.failRelayCreate) throw new Error('daemon refused relay create');
      // 输出与真实 Docker inspect 的权限、端口和挂载字段相同。
      const c = { Id: (next++).toString(16).padStart(64, '0'), Name: `/${def.container_name}`, Image: def.image,
        Config: { Image: def.image, User: relay ? 'node' : 'nginx', Labels: {
          ...def.labels, 'com.docker.compose.project': 'pi-air-channels', 'com.docker.compose.service': service,
        }, Env: relay ? [`PI_AIR_RELAY_BUILD=${service.slice('air-relay-'.length)}`, 'PI_AIR_RELAY_PORT=3000'] : [] },
        HostConfig: { Privileged: false, PortBindings: def.ports ? port(8080, def.ports[0].published) : {} },
        Mounts: (def.volumes ?? []).map(m => ({ Source: m.source, Destination: m.target, Type: m.type, RW: !m.read_only })),
        NetworkSettings: { Networks: { [NETWORK]: { NetworkID: net.Id, Aliases: [service, def.container_name] } } },
      };
      setRunning(c, false);
      containers.set(def.container_name, c);
      record(`create:${def.container_name}`);
      return '';
    }
    assert.equal(kind, 'container');
    if (op === 'ls') {
      const filter = args.at(-1);
      if (filter.startsWith('ancestor=')) {
        assert.deepEqual(args.slice(2, -1), ['-aq', '--no-trunc', '--filter']);
        return [...containers.values()].filter(c => c.Image === filter.slice('ancestor='.length)).map(c => c.Id).join('\n');
      }
      return containers.get(filter.slice('name=^/'.length, -1))?.Id ?? '';
    }
    if (op === 'inspect') return JSON.stringify([byId(arg)]);
    if (op === 'cp') {
      assert.ok(arg.startsWith(`${PWA}:/usr/share/nginx/html/`));
      record(`copy:${arg.split('/').at(-1)}`);
      if (arg.endsWith('/index.html')) await file(args[3], HTML);
      else if (arg.endsWith('/assets')) {
        await file(join(args[3], 'rc2.js'), '// legacy');
        if (inject.link) await symlink('/does-not-exist', join(args[3], 'linked.js'));
      } else await file(join(args[3], 'dark-100x200.png'), 'legacy image');
      return '';
    }
    const c = byId(op === 'stop' ? args.at(-1) : arg);
    assert.ok(c, args.join(' '));
    const name = c.Name.slice(1);
    if (op === 'start') {
      if (name === SITE_NAME) assert.equal(containers.get('pi-air-pwa').State.Running, false);
      setRunning(c, true);
    } else if (op === 'stop') setRunning(c, false);
    else if (op === 'rm') {
      assert.equal(c.State.Running, false);
      if (inject.failRelayRemove && name.startsWith('pi-air-channels-air-relay-')) throw new Error('daemon refused container removal');
      containers.delete(name);
    } else {
      assert.equal(op, 'exec');
      assert.equal(args[3], 'nginx');
      const conf = await readFile(join(c.Mounts[1].Source, 'default.conf'), 'utf8');
      record(`nginx:${args.slice(4).join(' ')}:${conf.includes('/relay/1/')}:${conf.includes('/relay/2/')}`);
      if (inject.rejectReload && args[4] === '-t' && conf.includes('/relay/2/')) throw new Error('/contains/private/root');
      return '';
    }
    record(`${op}:${name}`);
    return '';
  }

  const probes = {
    async relays(origin, builds) {
      assert.equal(origin, 'http://127.0.0.1:13201');
      trace.push(`promotion-relays:${builds.map(build => build.id).join(',')}`);
    },
    async site(origin, value, legacyFiles) {
      if (value.initialize) assert.equal(legacyFiles.length, 2);
      trace.push(`probe:${origin}`);
      if (inject.failPublic && origin === SITE) throw new Error('public unavailable');
    },
    async confirm(origin, _root, catalog) { trace.push(`confirm:${origin}:${catalog.generation}`); },
    async legacyPwa(origin, hash) { assert.equal(hash, SHA); trace.push(`legacy-pwa:${origin}`); },
    async legacyRelay(origin) { trace.push(`legacy-relay:${origin}`); },
    async retired(origin, ids) {
      assert.equal(origin, 'http://127.0.0.1:13201');
      trace.push(`retired:${ids.join(',')}`);
      if (inject.failRetiredProbe) throw new Error('retired route still available');
    },
  };
  const adapter = dockerAdapter({ exec, probes });
  const initialize = await stage(ctx(1));
  async function publish(value) {
    await adapter.preflight(value);
    await adapter.prepare(value);
    await adapter.probe(value);
    await adapter.confirm(value);
  }
  return { root, ctx, stage, initialize, inject, containers, images, trace, adapter, publish };
}

test('远端只接收下载记录，贯穿预约、原子站点、模拟 Compose 和跨渠道复用，保留旧服务', async t => {
  const { root, initialize, adapter, containers, trace } = await fixture(t);
  const { stage, evidence } = initialize;
  await chmod(root, 0o700);
  await chmod(stage, 0o700);
  for (const dir of ['private', 'web']) await rm(join(root, dir), { recursive: true });
  for (const fileName of ['sw.js', 'air-push.js', 'manifest.webmanifest', 'app-icon-192.png', 'app-icon-512.png', 'apple-touch-icon.png', 'icon.svg', 'logo.svg']) {
    await file(join(stage, 'shell', fileName), fileName);
  }
  const dir = join(stage, 'versions/1');
  await file(join(dir, 'index.html'), 'entry');
  await file(join(dir, 'index.json'), JSON.stringify({ schema: 1, build: 1, files: [{ path: 'index.html', ...fileSummary(join(dir, 'index.html')) }] }));
  const asset = text => ({ sha256: createHash('sha256').update(text).digest('hex'), bytes: text.length });
  const payloads = { arm64: asset('arm64'), x64: asset('x64') };
  const inputs = { pwa: SHA, relay: SHA, host: SHA };
  const component = { input: SHA, outer: 4, id: 1 };
  const peer = { ...component, control: 1, session: 2 };
  const builds = { pwa: { ...peer, cache: 1, indexSha256: fileSummary(join(dir, 'index.json')).sha256 },
    relay: { ...component, imageSha256: relayImage(1).slice(7) }, host: { ...peer, data: 1, payloads } };
  const options = { state: null, inputs, sha: REVISION, channel: 'preview' };
  async function run(stage, options, compiled, promoteGeneration) {
    const job = `job-${randomUUID()}`;
    await mkdir(join(root, job), { mode: 0o700 });
    if (promoteGeneration) {
      stage = join(root, job, 'stage');
      await mkdir(stage, { mode: 0o700 });
    }
    const { channel, sha } = options;
    const repo = channel === 'preview' ? 'yefengr/pi-deck' : 'yefengr/pi-air';
    const plan = planChannel(options);
    const { generation, version } = plan;
    const download = { host: 1, channel, sha, version, arm64: asset(`${channel}-arm64`), x64: asset(`${channel}-x64`) };
    const binding = promoteGeneration ? stableEvidence(root, options, plan, download, promoteGeneration) : previewEvidence(sha);
    const spec = { job, options, initialize: !options.state, builds: compiled, plan, promoteGeneration, download,
      evidence: { ...evidence, githubAuthorized: true, ...binding, platform: deploymentInfo(root).platform } };
    const preflight = promoteGeneration && await inspectPromotion(root, promoteGeneration, undefined, undefined, adapter);
    assert.equal(reserveJob(root, stage, spec).status, 'reserved');
    assert.equal(channelReceipt(root, generation).job, job);
    if (promoteGeneration) {
      await assert.rejects(inspectPromotion(root, promoteGeneration, undefined, undefined, adapter), /预约/);
      const other = structuredClone(spec);
      other.download.arm64.sha256 = '1'.repeat(64);
      await assert.rejects(inspectPromotion(root, promoteGeneration, undefined, other, adapter));
      assert.deepEqual(await inspectPromotion(root, promoteGeneration, undefined, spec, adapter), preflight);
    }
    const github = { id: generation, sha, repo, tag: `air-v${version}`, prerelease: channel === 'preview', download };
    spec.evidence.github = github;
    let accepted = false;
    const receipt = await activateJob(root, stage, spec, adapter, () => {
      accepted = channelReceipt(root, generation).status === 'pending';
    });
    assert.ok(accepted);
    assert.deepEqual(channelReceipt(root, generation).github, github);
    assert.equal(deploymentInfo(root).pending, undefined);
    return receipt;
  }
  const first = await run(stage, options, builds);
  assert.equal(first.status, 'success', JSON.stringify(first));
  const sourceRecord = findPreview(root, 1);
  const { state, floor } = deploymentInfo(root);
  const stable = { sha: REVISION, state, floor, channel: 'stable', promote: sourceRecord.version };
  const second = await run(undefined, stable, {}, 1);
  assert.equal(second.status, 'success', JSON.stringify(second));
  assert.equal(await readFile(join(root, 'web/current/shell/air-push.js'), 'utf8'), 'air-push.js');
  assert.equal(deploymentInfo(root).state.catalog.downloads.length, 2);
  assert.ok(!(await readdir(join(root, 'private'))).includes('cores'));
  assert.ok(!(await readdir(join(root, 'web'))).includes('downloads'));
  assert.equal(containers.get('pi-air-relay').State.Running, true);
  assert.equal(trace.filter(item => item.startsWith('create:pi-air-channels-air-relay')).length, 1);
});

function ordered(trace, ...steps) {
  let cursor = -1;
  for (const message of steps) {
    const next = trace.indexOf(message, cursor + 1);
    assert.ok(next > cursor, `${message} 未按序执行：${trace.join(' → ')}`);
    cursor = next;
  }
}

test('RC.2 先回环验活，然后只停止旧 PWA 接管；旧 Relay 与资源保留', async t => {
  const f = await fixture(t);
  await f.publish(f.initialize);
  assert.equal(f.containers.has(TRIAL_NAME), false);
  assert.equal(f.containers.get('pi-air-relay').State.Running, true);
  assert.equal(f.containers.get('pi-air-pwa').State.Running, false);
  assert.equal(f.containers.get(SITE_NAME).State.Running, true);
  assert.equal(await readFile(join(f.root, 'web/assets/rc2.js'), 'utf8'), '// legacy');
  assert.equal(await readFile(join(f.root, 'web/startup/dark-100x200.png'), 'utf8'), 'legacy image');
  ordered(f.trace, 'copy:index.html', `create:${TRIAL_NAME}`, 'probe:http://127.0.0.1:13202',
    'legacy-pwa:https://air.yefengr.cn', 'stop:pi-air-pwa', `create:${SITE_NAME}`,
    'confirm:http://127.0.0.1:13201:1', `probe:${SITE}`, `rm:${TRIAL_NAME}`, `confirm:${SITE}:1`);
});

test('首次公网失败只移除新网站，恢复并验活同一 RC.2 容器', async t => {
  const f = await fixture(t);
  await f.adapter.preflight(f.initialize);
  await f.adapter.prepare(f.initialize);
  f.inject.failPublic = true;
  await assert.rejects(f.adapter.probe(f.initialize), /public unavailable/);
  await f.adapter.rollback({ ...f.initialize, restored: null });
  assert.equal(f.containers.get('pi-air-pwa').Id, PWA);
  assert.equal(f.containers.get('pi-air-pwa').State.Running, true);
  assert.equal(f.containers.get('pi-air-relay').State.Running, true);
  assert.equal(f.containers.has(SITE_NAME), false);
  assert.equal(f.containers.has(TRIAL_NAME), false);
  assert.equal(f.containers.has('pi-air-channels-air-relay-1'), true);
  ordered(f.trace, `stop:${SITE_NAME}`, `rm:${SITE_NAME}`, 'start:pi-air-pwa', 'legacy-pwa:http://127.0.0.1:13201', `rm:${TRIAL_NAME}`);
});

test('不明前序、授权、旧资产或镜像都不能接管', async t => {
  await t.test('授权不明不调用 Docker', async inner => {
    const f = await fixture(inner);
    const evidence = { ...f.initialize.evidence, authorized: false };
    await assert.rejects(f.adapter.preflight({ ...f.initialize, evidence }), /授权/);
    assert.deepEqual(f.trace, []);
  });
  await t.test('错误的真实旧镜像 revision 不允许拷贝', async inner => {
    const f = await fixture(inner);
    f.inject.wrongRevision = true;
    await assert.rejects(f.adapter.preflight(f.initialize), /镜像来源/);
    assert.deepEqual(f.trace, []);
  });
  await t.test('错误的壳内旧入口阻断', async inner => {
    const f = await fixture(inner);
    await file(join(f.initialize.stage, 'shell/index.html'), '<html>not RC.2</html>');
    await assert.rejects(f.adapter.preflight(f.initialize), /未冻结/);
    assert.deepEqual(f.trace, []);
  });
  await t.test('旧资产符号链接阻断', async inner => {
    const f = await fixture(inner);
    f.inject.link = true;
    await assert.rejects(f.adapter.preflight(f.initialize), /旧版静态资产/);
    assert.ok(!(await readdir(f.initialize.stage)).some(name => name.startsWith('.channel-docker-rc2-')));
  });
  await t.test('载入归档后缺少预期的真实 ID', async inner => {
    const f = await fixture(inner);
    f.inject.wrongLoadedImage = true;
    await f.adapter.preflight(f.initialize);
    await assert.rejects(f.adapter.prepare(f.initialize), /image inspect/);
    await f.adapter.rollback(f.initialize);
    assert.equal(f.containers.get('pi-air-pwa').State.Running, true);
    assert.ok(!f.trace.some(entry => entry.startsWith('create:') || entry.startsWith('stop:')));
  });
});

test('后续发布先挂并集，回收按路由、容器、镜像、pin 顺序且可幂等重试', async t => {
  const f = await fixture(t);
  await f.publish(f.initialize);
  const value = await f.stage(f.ctx(2, f.initialize.catalog));
  await f.publish(value);
  assert.ok(f.containers.has('pi-air-channels-air-relay-1'));
  await assert.rejects(f.adapter.collect({ ...value, retired: { builds: { relay: [2] } } }), /在用 Relay/);
  f.inject.foreignNetwork = true;
  const retire = { ...value, retired: { builds: { relay: [1] } } };
  await assert.rejects(f.adapter.collect(retire), /其他项目或未核验/);
  assert.ok(f.containers.has('pi-air-channels-air-relay-1'));
  f.inject.foreignNetwork = false;
  const protectedIds = [...f.images.keys()].filter(image => image !== relayImage(1));
  await f.adapter.collect(retire);
  ordered(f.trace, 'start:pi-air-channels-air-relay-2', 'nginx:-t:true:true', 'nginx:-s reload:true:true',
    `confirm:${SITE}:2`, 'nginx:-t:false:true', 'nginx:-s reload:false:true', 'retired:1',
    `stop:${relayName(1)}`, `rm:${relayName(1)}`, `image-rm:${relayImage(1)}`);
  assert.deepEqual([...f.images.keys()], protectedIds);
  await assert.rejects(readFile(relayPin(f.root, 1)), { code: 'ENOENT' });
  assert.equal(await readFile(relayPin(f.root, 2), 'utf8'), relayImage(2));
  assert.ok(!f.trace.includes('stop:pi-air-relay'));
  assert.equal(f.trace.filter(entry => entry === `create:${SITE_NAME}`).length, 1);
  const before = f.trace.length;
  await f.adapter.collect(retire);
  assert.deepEqual(f.trace.slice(before), ['retired:1']);
});

test('晋升 Docker 预检只读，非目标 Relay 的 pin、镜像、运行态、归属也不能缺', async t => {
  const f = await fixture(t);
  await f.publish(f.initialize);
  const value = await f.stage(f.ctx(2, f.initialize.catalog));
  value.catalog.builds.relay.unshift(f.initialize.catalog.builds.relay[0]);
  await f.publish(value);
  const { siteImage, legacyHtmlSha256 } = value.evidence;
  const preflight = () => f.adapter.preflightPromotion({ root: f.root, catalog: value.catalog, siteImage, legacyHtmlSha256 });
  f.trace.length = 0;
  await preflight();
  assert.deepEqual(f.trace, ['promotion-relays:1,2']);

  f.trace.length = 0;
  const old = f.containers.get(relayName(1));
  setRunning(old, false);
  await assert.rejects(preflight(), /保留 Relay 未在本站受管网络运行/);
  setRunning(old, true);
  const pin = relayPin(f.root, 1);
  await writeFile(pin, relayImage(2));
  await assert.rejects(preflight(), /受管 Relay 镜像与构建记录不符/);
  await writeFile(pin, relayImage(1));
  const image = f.images.get(relayImage(1));
  f.images.delete(relayImage(1));
  await assert.rejects(preflight(), /保留构建镜像缺失/);
  f.images.set(relayImage(1), image);
  old.Config.Labels[rootLabel] = '/other-root';
  await assert.rejects(preflight(), /运行容器与本站受管镜像/);
  old.Config.Labels[rootLabel] = f.root;

  f.inject.foreignNetwork = true;
  await assert.rejects(preflight(), /本站网络存在其他项目/);
  f.inject.foreignNetwork = false;
  const oldPwa = f.containers.get('pi-air-pwa');
  setRunning(oldPwa, true);
  await assert.rejects(preflight(), /无法确认 RC.2 前序容器/);
  setRunning(oldPwa, false);
  f.containers.set(TRIAL_NAME, { ...f.containers.get(SITE_NAME), Id: 'f'.repeat(64), Name: `/${TRIAL_NAME}` });
  await assert.rejects(preflight(), /未对账的临时网站容器/);
  assert.deepEqual(f.trace, []);
});

async function retirement(t) {
  const f = await fixture(t);
  await f.publish(f.initialize);
  const value = await f.stage(f.ctx(2, f.initialize.catalog));
  await f.publish(value);
  return { ...f, pin: relayPin(f.root, 1), image: f.images.get(relayImage(1)),
    collect: () => f.adapter.collect({ ...value, retired: { builds: { relay: [1] } } }) };
}

test('路由未证实撤下、pin 不符或容器未安全移除时不删镜像', async t => {
  const f = await retirement(t);
  f.inject.failRetiredProbe = true;
  await assert.rejects(f.collect(), /retired route still available/);
  assert.equal(f.containers.get(relayName(1)).State.Running, true);
  f.inject.failRetiredProbe = false;
  await writeFile(f.pin, relayImage(2));
  await assert.rejects(f.collect(), /镜像与构建记录不符/);
  await rm(f.pin);
  await assert.rejects(f.collect(), /缺少固定镜像记录/);
  assert.equal(f.containers.get(relayName(1)).State.Running, true);
  await writeFile(f.pin, relayImage(1));
  f.inject.failRelayRemove = true;
  await assert.rejects(f.collect(), /container rm/);
  assert.equal(f.containers.get(relayName(1)).State.Running, false);
  assert.ok(f.images.has(relayImage(1)));
  assert.equal(await readFile(f.pin, 'utf8'), relayImage(1));
  f.inject.failRelayRemove = false;
  await f.collect();
  assert.ok(!f.images.has(relayImage(1)));
});

test('镜像归属或删除不明确时保留 pin，容器已经不存在也能重试', async t => {
  const f = await retirement(t);
  const otherName = 'another-project-stopped';
  f.containers.set(otherName, { ...f.containers.get(relayName(1)), Id: 'f'.repeat(64), Name: `/${otherName}`, State: { Running: false } });
  await assert.rejects(f.collect(), /仍被其他容器引用/);
  assert.ok(!f.containers.has(relayName(1)));
  assert.ok(f.containers.has(otherName));
  f.containers.delete(otherName);
  f.image.Config.Labels = { 'com.docker.compose.project': 'pi-air' };
  await assert.rejects(f.collect(), /不是本站专属/);
  f.image.Config.Labels = null;
  f.image.RepoTags = ['other-project/relay:retained'];
  await assert.rejects(f.collect(), /不是本站专属/);
  f.image.RepoTags = [];
  f.image.Id = relayImage(2);
  await assert.rejects(f.collect(), /不是本站专属/);
  f.image.Id = relayImage(1);
  f.inject.failImageList = true;
  await assert.rejects(f.collect(), /image ls/);
  f.inject.failImageList = false;
  f.inject.failImageRemove = true;
  await assert.rejects(f.collect(), /image rm/);
  assert.ok(f.images.has(relayImage(1)));
  assert.equal(await readFile(f.pin, 'utf8'), relayImage(1));
  f.inject.failImageRemove = false;
  await f.collect();
  assert.ok(!f.images.has(relayImage(1)));
  await assert.rejects(readFile(f.pin), { code: 'ENOENT' });
});

test('失败候选无容器但有 pin 时回收，镜像已缺失时只删 pin，未知镜像不动', async t => {
  const f = await fixture(t);
  await f.publish(f.initialize);
  const failed = await f.stage(f.ctx(2, f.initialize.catalog));
  await f.adapter.preflight(failed);
  f.inject.failRelayCreate = true;
  await assert.rejects(f.adapter.prepare(failed), /compose --project-directory/);
  assert.ok(!f.containers.has(relayName(2)));
  assert.ok(f.images.has(relayImage(2)));
  f.inject.failRelayCreate = false;
  const value = await f.stage(f.ctx(3, f.initialize.catalog));
  value.catalog.builds.relay.unshift(f.initialize.catalog.builds.relay[0]);
  await f.publish(value);
  const unknown = relayImage(4);
  f.images.set(unknown, { Id: unknown });
  const alreadyRemoved = relayPin(f.root, 5);
  await writeFile(alreadyRemoved, relayImage(5));
  await f.adapter.collect({ ...value, retired: { builds: { relay: [2, 4, 5] } } });
  assert.ok(!f.images.has(relayImage(2)));
  assert.ok(f.images.has(unknown));
  await assert.rejects(readFile(relayPin(f.root, 2)), { code: 'ENOENT' });
  await assert.rejects(readFile(alreadyRemoved), { code: 'ENOENT' });
});

test('候选 Nginx 校验失败恢复旧配置；可见后回退保留两代实例并读回高代目录', async t => {
  const f = await fixture(t);
  await f.publish(f.initialize);
  const value = await f.stage(f.ctx(2, f.initialize.catalog));
  await f.adapter.preflight(value);
  f.inject.rejectReload = true;
  await assert.rejects(f.adapter.prepare(value), /校验或平滑/);
  await f.adapter.rollback({ ...value, restored: null });
  ordered(f.trace, 'nginx:-t:true:true', 'nginx:-t:true:false', 'nginx:-s reload:true:false', `confirm:${SITE}:1`);
  f.inject.rejectReload = false;
  await f.adapter.prepare(value);
  await f.adapter.rollback({ ...value, restored: { ...value.previous, generation: 3 } });
  assert.ok(f.containers.has('pi-air-channels-air-relay-1') && f.containers.has('pi-air-channels-air-relay-2'));
  assert.ok(f.trace.includes(`confirm:${SITE}:3`));
});
