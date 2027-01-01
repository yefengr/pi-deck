import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicFile, requireDocker } from './channel-docker-files.mjs';

export const PROJECT = 'pi-air-channels';
export const SITE_SERVICE = 'site';
export const TRIAL_SERVICE = 'trial';
export const SITE_PORT = 13201;
export const TRIAL_PORT = 13202;
export const LEGACY_RELAY_PORT = 13200;
const LEGACY_PROJECT = 'pi-air';
const NETWORK = `${PROJECT}_default`;
const ROOT_LABEL = 'io.pi-air.channels.root';
const IMAGE_LABEL = 'io.pi-air.channels.image';
const PROJECT_LABEL = 'com.docker.compose.project';
const SERVICE_LABEL = 'com.docker.compose.service';
const NETWORK_LABEL = 'com.docker.compose.network';
const REVISION_LABEL = 'org.opencontainers.image.revision';
const LEGACY_SHA = 'd81c75a6c8862fe669f1743c696a8cdbc56ac005';
const LEGACY_TAG = `1.0.0-rc.2-${LEGACY_SHA}`;
const OLD_DEFAULT_RELAY = 'wss://air-relay.yefengr.cn';
const ID = /^[0-9a-f]{64}$/;
export const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const invoke = promisify(execFile);
export const relayService = id => `air-relay-${id}`;
const isRelay = service => /^air-relay-[1-9][0-9]*$/.test(service);
const targetMounts = Object.freeze({ web: '/srv/air', nginx: '/etc/nginx/conf.d' });

async function execute(args, { timeout }) {
  const { PATH, HOME, LANG } = process.env;
  // 不继承 DOCKER_HOST、代理或 Compose 环境；只访问授权 SSH 宿主机本地默认 Docker。
  const { stdout } = await invoke('docker', ['--context', 'default', ...args], {
    env: { PATH, HOME, LANG }, timeout, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024,
  });
  return stdout;
}

function imageEnv(container, name, value) {
  const entries = container.Config?.Env?.filter(entry => entry.startsWith(`${name}=`));
  return entries?.length === 1 && entries[0] === `${name}=${value}`;
}

function actualBindings(ports) {
  return Object.entries(ports ?? {}).flatMap(([key, bindings]) => Array.isArray(bindings) ?
    bindings.map(entry => `${key} ${entry.HostIp}:${entry.HostPort}`) : []);
}

function portsMatch(container, internal, host, running) {
  const declared = container.HostConfig?.PortBindings ?? {};
  if (host === null) return Object.keys(declared).length === 0 && !actualBindings(container.NetworkSettings?.Ports).length;
  const expected = `${internal}/tcp 127.0.0.1:${host}`;
  const mapped = actualBindings(declared);
  if (Object.keys(declared).length !== 1 || mapped.length !== 1 || mapped[0] !== expected) return false;
  const live = actualBindings(container.NetworkSettings?.Ports);
  return !running || live.length === 1 && live[0] === expected;
}

function one(text) {
  let values;
  try { values = JSON.parse(text); } catch { /* 输出无法辨认，不视作没有资源。 */ }
  requireDocker(Array.isArray(values) && values.length === 1 && values[0] && typeof values[0] === 'object', 'Docker 检查结果不明确');
  return values[0];
}

function mount(source, target) {
  return { type: 'bind', source, target, read_only: true, bind: { create_host_path: false } };
}

function composeSpec(root, nginx, service, image) {
  const container = {
    image,
    pull_policy: 'never',
    restart: service === TRIAL_SERVICE ? 'no' : 'unless-stopped',
    container_name: `${PROJECT}-${service}`,
    labels: { [ROOT_LABEL]: root, [IMAGE_LABEL]: image },
  };
  if (!isRelay(service)) {
    container.ports = [{ target: 8080, published: String(service === SITE_SERVICE ? SITE_PORT : TRIAL_PORT), host_ip: '127.0.0.1' }];
    container.volumes = [mount(join(root, 'web'), targetMounts.web), mount(nginx, targetMounts.nginx)];
  }
  // Compose 对 JSON 字符串同样执行插值；文件系统路径中的 $ 是字面值。
  return JSON.stringify({ name: PROJECT, services: { [service]: container },
    networks: { default: { name: NETWORK, labels: { [ROOT_LABEL]: root } } } },
  (_key, value) => typeof value === 'string' ? value.replaceAll('$', () => '$$') : value);
}

export function dockerEngine(call = execute) {
  async function command(args, timeout = 30_000) {
    try {
      const stdout = await call(args, { timeout });
      if (typeof stdout === 'string') return stdout.trim();
    } catch { /* 不把 Docker daemon、路径、环境变量或命令 stderr 带入发布回执。 */ }
    throw new Error(`Docker 操作失败：${args.slice(0, 2).join(' ')}`);
  }

  async function container(name) {
    const ids = (await command(['container', 'ls', '-aq', '--no-trunc', '--filter', `name=^/${name}$`])).split('\n').filter(Boolean);
    requireDocker(ids.length <= 1 && ids.every(id => ID.test(id)), '容器身份不明确');
    if (!ids.length) return null;
    const c = one(await command(['container', 'inspect', ids[0]]));
    requireDocker(c.Id === ids[0] && c.Name === `/${name}`, '容器名称和真实 ID 不一致');
    return c;
  }

  async function legacy(service, status, pinned, healthy = true) {
    const c = await container(`${LEGACY_PROJECT}-${service}`);
    const port = service === 'relay' ? LEGACY_RELAY_PORT : SITE_PORT;
    const running = status === 'running';
    const labels = c?.Config?.Labels;
    const ref = c?.Config?.Image;
    const refPattern = new RegExp(`^[a-z0-9._:/-]+/pi-air-${service}-production:${LEGACY_TAG.replaceAll('.', '\\.')}$`);
    requireDocker(c && labels?.[PROJECT_LABEL] === LEGACY_PROJECT && labels?.[SERVICE_LABEL] === service &&
      typeof ref === 'string' && refPattern.test(ref) && IMAGE_ID.test(c.Image) &&
      (!pinned || pinned.container === c.Id && pinned.image === c.Image) && c.State?.Status === status &&
      c.State.Running === running && !c.State.Paused && !c.State.Restarting && !c.State.Dead &&
      portsMatch(c, 3000, port, running) && (!running || !healthy || c.State.Health?.Status === 'healthy') &&
      (service !== 'pwa' || imageEnv(c, 'PI_AIR_DEFAULT_RELAY_URL', OLD_DEFAULT_RELAY)), '无法确认 RC.2 前序容器、端口或状态');
    const image = one(await command(['image', 'inspect', ref]));
    requireDocker(image.Id === c.Image && image.Config?.Labels?.[REVISION_LABEL] === LEGACY_SHA && image.RepoTags?.includes(ref),
      'RC.2 标签与当前容器镜像来源不匹配');
    return { container: c.Id, image: c.Image };
  }

  async function network(root) {
    const lines = (await command(['network', 'ls', '--no-trunc', '--format', '{{.ID}} {{.Name}}'])).split('\n').filter(Boolean);
    const ids = lines.map(line => line.split(' ')).filter(([, name]) => name === NETWORK).map(([id]) => id);
    requireDocker(ids.length <= 1 && ids.every(id => ID.test(id)), '站点网络身份不明确');
    if (!ids.length) return null;
    const net = one(await command(['network', 'inspect', ids[0]]));
    requireDocker(net.Id === ids[0] && net.Name === NETWORK && net.Scope === 'local' && net.Driver === 'bridge' &&
      net.Labels?.[ROOT_LABEL] === root && net.Labels?.[PROJECT_LABEL] === PROJECT && net.Labels?.[NETWORK_LABEL] === 'default',
    '网络不是本站独立 Compose 网络');
    return net;
  }

  async function owned({ root, nginx, service, image, net, running }) {
    const c = await container(`${PROJECT}-${service}`);
    if (!c) return null;
    const labels = c.Config?.Labels;
    const attachment = c.NetworkSettings?.Networks?.[NETWORK];
    const relay = isRelay(service);
    const desiredMounts = relay ? [] : [[join(root, 'web'), targetMounts.web], [nginx, targetMounts.nginx]];
    const bound = relay ? null : service === SITE_SERVICE ? SITE_PORT : TRIAL_PORT;
    requireDocker(net && labels?.[PROJECT_LABEL] === PROJECT && labels?.[SERVICE_LABEL] === service && labels?.[ROOT_LABEL] === root &&
      typeof c.Image === 'string' && IMAGE_ID.test(c.Image) && labels?.[IMAGE_LABEL] === c.Image &&
      (image === undefined || c.Image === image) && c.Config.Image === c.Image && c.Config.User === (relay ? 'node' : 'nginx') &&
      c.HostConfig?.Privileged === false && c.State && !c.State.Paused && !c.State.Dead &&
      (running === undefined || c.State.Running === running) &&
      (!running || c.State.Status === 'running') && portsMatch(c, 8080, bound, c.State.Running) &&
      Object.keys(c.NetworkSettings?.Networks ?? {}).length === 1 && attachment &&
      (!attachment.NetworkID && !c.State.Running || attachment.NetworkID === net.Id) &&
      (!c.State.Running || attachment.Aliases?.includes(service) && Object.hasOwn(net.Containers ?? {}, c.Id)) &&
      c.Mounts?.length === desiredMounts.length && desiredMounts.every(([source, dest]) => c.Mounts.some(m =>
        m.Type === 'bind' && m.Source === source && m.Destination === dest && m.RW === false)) &&
      (!relay || imageEnv(c, 'PI_AIR_RELAY_BUILD', service.slice('air-relay-'.length)) && imageEnv(c, 'PI_AIR_RELAY_PORT', '3000')),
    '运行容器与本站受管镜像、端口、挂载或网络不匹配');
    return c;
  }

  async function imageExists(image) {
    requireDocker(typeof image === 'string' && IMAGE_ID.test(image), 'Docker 镜像 ID 不合法');
    // 先区别确实不在本机和 daemon/inspect 出错。
    const list = (await command(['image', 'ls', '-aq', '--no-trunc'])).split('\n').filter(Boolean);
    requireDocker(list.every(id => IMAGE_ID.test(id)), 'Docker 本地镜像清单不明确');
    return list.includes(image);
  }

  async function inspectImage(image) {
    requireDocker(one(await command(['image', 'inspect', image])).Id === image, '本地镜像真实 ID 与候选不一致');
  }

  async function checkImage(image) {
    requireDocker(await imageExists(image), '保留构建镜像缺失');
    await inspectImage(image);
  }

  async function load(image, archive, permit) {
    if (!await imageExists(image)) {
      requireDocker(permit, '保留构建镜像缺失');
      const info = await lstat(archive);
      requireDocker(info.isFile() && info.nlink === 1 && info.size > 0, '镜像候选不是普通 Docker 归档');
      await command(['image', 'load', '--input', archive], 180_000);
    }
    await inspectImage(image);
  }

  async function removeRelayImage({ root, id, image }) {
    if (!await imageExists(image)) return;
    const info = one(await command(['image', 'inspect', image]));
    const labels = info.Config?.Labels;
    const untagged = refs => refs === null || Array.isArray(refs) && refs.length === 0;
    requireDocker(info.Id === image && imageEnv(info, 'PI_AIR_RELAY_BUILD', String(id)) &&
      untagged(info.RepoTags) && untagged(info.RepoDigests) &&
      (!labels || typeof labels === 'object' && !Array.isArray(labels) &&
        [[PROJECT_LABEL, PROJECT], [ROOT_LABEL, root], [SERVICE_LABEL, relayService(id)]].every(([key, expected]) =>
          !Object.hasOwn(labels, key) || labels[key] === expected)), '镜像不是本站专属的退役 Relay');
    // 包含已停止及异项目容器；Docker 非强制删除仍会复核引用，不顺带回收父镜像。
    const references = await command(['container', 'ls', '-aq', '--no-trunc', '--filter', `ancestor=${image}`]);
    requireDocker(!references, '退役 Relay 镜像仍被其他容器引用或引用不明');
    await command(['image', 'rm', '--no-prune', image]);
  }

  async function create({ root, nginx, runtime, service, image }) {
    const path = join(runtime, 'compose.json');
    await atomicFile(path, composeSpec(root, nginx, service, image), 0o600);
    await command(['compose', '--project-directory', root, '--project-name', PROJECT, '--env-file', '/dev/null', '--file', path,
      'up', '--no-start', '--no-build', '--no-recreate', '--pull', 'never', service], 120_000);
  }

  return { command, container, legacy, network, owned, checkImage, load, removeRelayImage, create,
    async stop(id) { await command(['container', 'stop', '--time', '10', id]); },
    async start(id) { await command(['container', 'start', id]); },
    async remove(id) { await command(['container', 'rm', id]); },
    async nginx(id, ...args) { await command(['container', 'exec', id, 'nginx', ...args]); },
  };
}

export function verifyNetworkMembers(net, containers) {
  if (!net) return;
  const accepted = new Set(containers.map(c => c.Id));
  requireDocker(Object.keys(net.Containers ?? {}).every(id => accepted.has(id)), '本站网络存在未核验的容器');
}
