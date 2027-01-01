import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { channelNginx } from './channel-nginx.mjs';
import { atomicFile, directory, dockerDirectory, exists, frozenHtml, hashBytes, legacyAssets,
  placeLegacyAssets, readBounded, removeDockerFile, requireDocker, SHA256, validId } from './channel-docker-files.mjs';
import { createChannelProbes } from './channel-docker-probe.mjs';
import { dockerEngine, IMAGE_ID, LEGACY_RELAY_PORT, PROJECT, relayService, SITE_PORT,
  SITE_SERVICE, TRIAL_PORT, TRIAL_SERVICE, verifyNetworkMembers } from './channel-docker-engine.mjs';

const SITE = 'https://air.yefengr.cn';
const LEGACY_RELAY = 'https://air-relay.yefengr.cn';
const LEGACY_SOURCE = '/usr/share/nginx/html';
const LOCAL = port => `http://127.0.0.1:${port}`;
const PREDECESSOR_FILE = 'rc2.json';
const MAX_CONFIG_BYTES = 256 * 1024;

function authorize({ evidence, previous, initialize }) {
  requireDocker(evidence?.authorized === true && evidence.site === SITE && typeof evidence.siteImage === 'string' &&
    IMAGE_ID.test(evidence.siteImage) && typeof evidence.legacyHtmlSha256 === 'string' && SHA256.test(evidence.legacyHtmlSha256) &&
    typeof initialize === 'boolean' && initialize === (previous === null), '站点、前序或生产授权不明确');
}

function paths(root) {
  const runtime = join(root, 'private', 'channel-docker');
  return { runtime, nginx: join(runtime, 'nginx'), web: join(root, 'web') };
}

const relayPin = (root, id) => join(paths(root).runtime, `relay-${id}.id`);

// 可见后回退或候选探测失败都会留下实例，不能只凭容器自己声明的 label 回收。
async function readPin(file, expected) {
  const image = (await readBounded(file, 80)).toString();
  requireDocker(IMAGE_ID.test(image) && (!expected || image === expected), '受管 Relay 镜像与构建记录不符');
  return image;
}

function relayUnion(previous, catalog) {
  const relays = new Map((previous?.builds.relay ?? []).map(build => [build.id, build]));
  for (const relay of catalog.builds.relay) {
    requireDocker(validId(relay.id) && SHA256.test(relay.imageSha256) && (!relays.has(relay.id) ||
      relays.get(relay.id).imageSha256 === relay.imageSha256), '同一 Relay 构建不能更换镜像');
    relays.set(relay.id, relay);
  }
  return relays;
}

async function readPredecessor(runtime, digest) {
  const record = JSON.parse((await readBounded(join(runtime, PREDECESSOR_FILE), 2048)).toString('utf8'));
  requireDocker(record?.sha256 === digest && [record.pwa, record.relay].every(entry => entry &&
    typeof entry.container === 'string' && SHA256.test(entry.container) &&
    typeof entry.image === 'string' && IMAGE_ID.test(entry.image)), '旧版迁移来源记录不匹配');
  return record;
}

/** H 在站点锁内调用；测试可注入 exec(args, {timeout}) → stdout 与 probes，不接真实远端。 */
export function dockerAdapter({ exec, probes = createChannelProbes() } = {}) {
  const engine = dockerEngine(exec);
  let candidate;

  function pending(ctx) {
    authorize(ctx);
    requireDocker(candidate?.root === ctx.root && candidate.stage === ctx.stage &&
      candidate.generation === ctx.catalog.generation, 'Docker 适配器没有该候选的预检记录');
    return candidate;
  }

  async function owned(root, service, image, net, running) {
    return engine.owned({ root, nginx: paths(root).nginx, service, image, net, running });
  }

  async function checkNetwork(root, net, builds, siteImage, trial) {
    if (!net) return;
    const containers = [];
    const services = new Set();
    for (const [id, { Name: name }] of Object.entries(net.Containers ?? {})) {
      const relay = /^pi-air-channels-air-relay-([1-9][0-9]*)$/.exec(name);
      let service, image;
      if (relay && validId(Number(relay[1]))) {
        service = relayService(Number(relay[1]));
        const build = builds.get(Number(relay[1]));
        image = build ? `sha256:${build.imageSha256}` : await readPin(relayPin(root, Number(relay[1])));
      } else if (name === `${PROJECT}-${SITE_SERVICE}` || trial && name === `${PROJECT}-${TRIAL_SERVICE}`) {
        service = name.slice(PROJECT.length + 1);
        image = siteImage;
      } else throw new Error('本站网络存在其他项目或未核验实例');
      const instance = await owned(root, service, image, net, true);
      requireDocker(instance?.Id === id, '站点网络成员身份不明确');
      const aliases = instance.NetworkSettings.Networks[net.Name].Aliases;
      requireDocker(aliases.every(alias => alias === service || alias === name || alias === id.slice(0, 12)), '站点网络别名不符合受管路由');
      containers.push(instance);
      services.add(service);
    }
    verifyNetworkMembers(net, containers);
    return services;
  }

  async function checkInstalled(root, net, relays, siteImage, legacyHtmlSha256) {
    const { runtime, nginx } = paths(root);
    await directory(runtime);
    await directory(nginx);
    const legacy = await readPredecessor(runtime, legacyHtmlSha256);
    await engine.legacy('pwa', 'exited', legacy.pwa);
    await engine.legacy('relay', 'running', legacy.relay);
    const site = await owned(root, SITE_SERVICE, siteImage, net, true);
    requireDocker(site, '正式站点未按受管镜像运行');
    const services = await checkNetwork(root, net, relays, siteImage, false);
    return { legacy, services };
  }

  async function preflightPromotion({ root, catalog, siteImage, legacyHtmlSha256 }) {
    requireDocker(typeof siteImage === 'string' && IMAGE_ID.test(siteImage) &&
      typeof legacyHtmlSha256 === 'string' && SHA256.test(legacyHtmlSha256), '站点镜像或前序摘要不明确');
    await directory(root);
    requireDocker(!await engine.container(`${PROJECT}-${TRIAL_SERVICE}`), '存在未对账的临时网站容器');
    const relays = relayUnion(null, catalog);
    const { services } = await checkInstalled(root, await engine.network(root), relays, siteImage, legacyHtmlSha256);
    await engine.checkImage(siteImage);
    for (const [id, build] of relays) {
      const image = `sha256:${build.imageSha256}`;
      await readPin(relayPin(root, id), image);
      await engine.checkImage(image);
      // checkNetwork 已以 owned(..., true) 验证所有当前网络成员；缺成员也不能进入晋升。
      requireDocker(services.has(relayService(id)), '保留 Relay 未在本站受管网络运行');
    }
    await probes.relays(LOCAL(SITE_PORT), [...relays.values()]);
  }

  async function newService(root, service, image, { allowCreate = true } = {}) {
    const local = paths(root);
    let net = await engine.network(root);
    let container = await owned(root, service, image, net);
    if (!container) {
      requireDocker(allowCreate, '正式网站容器缺失或不明');
      await engine.create({ root, ...local, service, image });
      net = await engine.network(root);
      container = await owned(root, service, image, net);
      requireDocker(container && !container.State.Running, '无法确认新建容器归属');
    }
    if (!container.State.Running) await engine.start(container.Id);
    const running = await owned(root, service, image, await engine.network(root), true);
    requireDocker(running?.Id === container.Id, '启动后的实际容器与候选不匹配');
    return running;
  }

  async function removeService(root, service, image) {
    const instance = await owned(root, service, image, await engine.network(root));
    if (!instance) return;
    if (instance.State.Running || instance.State.Restarting) await engine.stop(instance.Id);
    const stopped = await owned(root, service, image, await engine.network(root), false);
    requireDocker(stopped?.Id === instance.Id, '停止后的容器身份不明确');
    await engine.remove(stopped.Id);
  }

  async function applyRoutes(root, site, relayIds) {
    const bytes = channelNginx(relayIds);
    const config = join(paths(root).nginx, 'default.conf');
    const before = (await readBounded(config, MAX_CONFIG_BYTES)).toString('utf8');
    if (before === bytes) return;
    await atomicFile(config, bytes, 0o644);
    try {
      await engine.nginx(site.Id, '-t');
      await engine.nginx(site.Id, '-s', 'reload');
    } catch {
      await atomicFile(config, before, 0o644);
      await engine.nginx(site.Id, '-t');
      await engine.nginx(site.Id, '-s', 'reload');
      throw new Error('新 Relay 路由校验或平滑重载失败');
    }
  }

  async function copyLegacy(stage, pwa, digest, html) {
    const copy = await mkdtemp(join(stage, '.channel-docker-rc2-'));
    try {
      for (const entry of ['index.html', 'assets', 'startup']) {
        await engine.command(['container', 'cp', `${pwa.container}:${LEGACY_SOURCE}/${entry}`, join(copy, entry)]);
      }
      const exact = await readBounded(join(copy, 'index.html'), 2 * 1024 * 1024);
      requireDocker(hashBytes(exact) === digest && exact.equals(Buffer.from(html)), '旧容器入口与冻结 RC.2 壳不一致');
      return { copy, files: await legacyAssets(copy, html) };
    } catch (error) {
      await rm(copy, { recursive: true, force: true });
      throw error;
    }
  }

  async function preflight(ctx) {
    authorize(ctx);
    const { root, stage, previous, catalog, initialize, evidence } = ctx;
    const { runtime } = paths(root);
    await directory(root);
    await directory(stage);
    requireDocker(stage.startsWith(root + sep),
      '候选不是站点私有目录的子目录');
    const html = await frozenHtml(join(stage, 'shell', 'index.html'), evidence.legacyHtmlSha256);
    const net = await engine.network(root);
    const relays = relayUnion(previous, catalog);
    requireDocker(!(await engine.container(`${PROJECT}-${TRIAL_SERVICE}`)), '存在未对账的临时网站容器');
    let legacy;
    let copied;
    if (initialize) {
      requireDocker(!net && !(await engine.container(`${PROJECT}-${SITE_SERVICE}`)) && !(await exists(runtime)),
        '已存在新站运行状态，不能按首次接管处理');
      for (const id of relays.keys()) {
        requireDocker(!(await engine.container(`${PROJECT}-${relayService(id)}`)), '存在未知的候选 Relay 名称占用');
      }
      const pwa = await engine.legacy('pwa', 'running');
      const relay = await engine.legacy('relay', 'running');
      legacy = { pwa, relay, sha256: evidence.legacyHtmlSha256 };
      copied = await copyLegacy(stage, pwa, legacy.sha256, html);
    } else {
      ({ legacy } = await checkInstalled(root, net, relays, evidence.siteImage, evidence.legacyHtmlSha256));
      for (const build of relays.values()) await owned(root, relayService(build.id), `sha256:${build.imageSha256}`, net);
    }
    candidate = { root, stage, generation: catalog.generation, legacy, copied, relays, takeoverAttempt: false };
  }

  async function prepare(ctx) {
    const { legacy, copied, relays } = pending(ctx);
    const { root, stage, plan, initialize, evidence } = ctx;
    const { nginx, web } = paths(root);
    if (initialize) {
      const runtime = await dockerDirectory(root);
      await mkdir(nginx, { mode: 0o755 });
      await chmod(nginx, 0o755);
      await atomicFile(join(nginx, 'default.conf'), channelNginx([...relays.keys()]), 0o644);
      await atomicFile(join(runtime, PREDECESSOR_FILE), JSON.stringify(legacy), 0o600);
      await placeLegacyAssets(copied.copy, web);
      await rm(copied.copy, { recursive: true, force: true });
      await engine.load(evidence.siteImage, join(stage, 'site.tar'), true);
    }
    for (const [id, build] of relays) {
      const planRelay = plan.components.relay;
      const file = relayPin(root, id);
      const image = `sha256:${build.imageSha256}`;
      if (!await exists(file)) await atomicFile(file, image, 0o600);
      await readPin(file, image);
      await engine.load(image, join(stage, 'relay.tar'), planRelay.action === 'build' && planRelay.id === id);
      await newService(root, relayService(id), image);
    }
    const site = initialize ? await newService(root, TRIAL_SERVICE, evidence.siteImage) :
      await owned(root, SITE_SERVICE, evidence.siteImage, await engine.network(root), true);
    requireDocker(site, '正式网站容器身份改变');
    await checkNetwork(root, await engine.network(root), relays, evidence.siteImage, initialize);
    if (initialize) await engine.nginx(site.Id, '-t');
    else await applyRoutes(root, site, [...relays.keys()]);
  }

  async function probe(ctx) {
    const state = pending(ctx);
    const { root, initialize, evidence } = ctx;
    if (initialize) {
      await probes.site(LOCAL(TRIAL_PORT), ctx, state.copied.files);
      await probes.legacyPwa(LOCAL(SITE_PORT), state.legacy.sha256);
      await probes.legacyPwa(SITE, state.legacy.sha256);
      await probes.legacyRelay(LOCAL(LEGACY_RELAY_PORT));
      await probes.legacyRelay(LEGACY_RELAY);
      await engine.legacy('relay', 'running', state.legacy.relay);
      const old = await engine.legacy('pwa', 'running', state.legacy.pwa);
      state.takeoverAttempt = true;
      await engine.stop(old.container);
      await engine.legacy('pwa', 'exited', old);
      const site = await newService(root, SITE_SERVICE, evidence.siteImage);
      await engine.nginx(site.Id, '-t');
      await probes.confirm(LOCAL(SITE_PORT), root, ctx.catalog, ctx.candidateShell);
      await probes.site(SITE, ctx, state.copied.files);
      await removeService(root, TRIAL_SERVICE, evidence.siteImage);
    } else {
      await probes.site(LOCAL(SITE_PORT), ctx);
      await probes.site(SITE, ctx);
    }
  }

  async function confirm(ctx) {
    const { legacy } = pending(ctx);
    await probes.confirm(SITE, ctx.root, ctx.catalog, ctx.candidateShell);
    await engine.legacy('pwa', 'exited', legacy.pwa);
    await engine.legacy('relay', 'running', legacy.relay);
  }

  async function rollback(ctx) {
    const state = pending(ctx);
    const { root, initialize, evidence, restored } = ctx;
    if (!initialize) {
      // H 已用更高代次指向上代；不删除已曝光的候选路由或实例。
      await probes.confirm(SITE, root, restored ?? ctx.previous, restored ? ctx.restoredShell : ctx.previousShell);
      return;
    }
    const errors = [];
    if (state.takeoverAttempt) {
      try {
        await removeService(root, SITE_SERVICE, evidence.siteImage);
        const old = await engine.container('pi-air-pwa');
        if (old?.State?.Status === 'exited') {
          const pinned = await engine.legacy('pwa', 'exited', state.legacy.pwa);
          await engine.start(pinned.container);
        }
        await engine.legacy('pwa', 'running', state.legacy.pwa, false);
        await probes.legacyPwa(LOCAL(SITE_PORT), state.legacy.sha256);
        await probes.legacyPwa(SITE, state.legacy.sha256);
      } catch (error) { errors.push(error); }
    }
    try { await removeService(root, TRIAL_SERVICE, evidence.siteImage); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, '首次接管失败，原网站或临时容器状态须人工核对');
  }

  async function collect(ctx) {
    authorize(ctx);
    const { root, catalog, previous, evidence, retired } = ctx;
    const active = new Map(catalog.builds.relay.map(build => [build.id, build]));
    const protectedImages = new Set([evidence.siteImage, ...catalog.builds.relay.map(build => `sha256:${build.imageSha256}`)]);
    const removed = retired.builds.relay;
    requireDocker(Array.isArray(removed) && removed.every(id => validId(id) && !active.has(id)), '回收不能移除在用 Relay');
    const net = await engine.network(root);
    const site = await owned(root, SITE_SERVICE, evidence.siteImage, net, true);
    requireDocker(site, '回收前不能确认正式网站容器');
    await checkNetwork(root, net, relayUnion(previous, catalog), evidence.siteImage, false);
    await applyRoutes(root, site, [...active.keys()]);
    if (removed.length) await probes.retired(LOCAL(SITE_PORT), removed);
    for (const id of removed) {
      const file = relayPin(root, id);
      const service = relayService(id);
      if (!await exists(file)) {
        // 未开始准备，或已完成清理。容器仍在则不能猜测归属。
        requireDocker(!await engine.container(`${PROJECT}-${service}`), '退役 Relay 缺少固定镜像记录');
        continue;
      }
      const build = previous?.builds.relay.find(entry => entry.id === id);
      const image = await readPin(file, build && `sha256:${build.imageSha256}`);
      requireDocker(!protectedImages.has(image), '回收不能移除在用镜像');
      await removeService(root, service, image);
      await engine.removeRelayImage({ root, id, image });
      await removeDockerFile(file);
    }
  }

  return { preflightPromotion, preflight, prepare, probe, confirm, rollback, collect };
}
