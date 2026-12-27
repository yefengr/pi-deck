import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [tool, ...rawArgs] = process.argv.slice(2);
const args = tool === 'docker-compose' ? ['compose', ...rawArgs] : rawArgs;
const { MOCK_ROOT: root, MOCK_SIDE: side = 'local' } = process.env;
appendFileSync(join(root, 'calls'), `${JSON.stringify({ side, tool, args })}\n`);
const out = (value) => process.stdout.write(`${value}\n`);
const option = (flag) => args[args.indexOf(flag) + 1];
const error = () => { process.stderr.write('mock private target diagnostics\n'); process.exit(1); };

function ssh() {
  assert.equal(args.at(-2), 'deploy-example@your-ssh-alias');
  assert.ok(args.includes('StrictHostKeyChecking=yes'));
  const command = args.at(-1);
  if (command === 'uname -m') return out(process.env.MOCK_ARCH ?? 'x86_64');
  assert.ok(command.startsWith('bash -s -- ') || command.startsWith('umask 077; cat > '));
  assert.ok(command.includes(`${root}/remote`));
  const phase = /^bash -s -- '(preload|apply)' '([^']+)' /.exec(command);
  if (phase?.[1] === 'apply' && process.env.MOCK_APPLY_CONFLICT) {
    writeFileSync(join(phase[2], '.pwa-versions'), 'unclaimed\n');
  }
  if (phase && phase[1] === process.env.MOCK_RC_DRIFT_PHASE) {
    const state = join(phase[2], '.env');
    writeFileSync(state, readFileSync(state, 'utf8').replace(/^PWA_VERSION=.*/m, 'PWA_VERSION=drift'));
  }
  const result = spawnSync('/bin/bash', ['-c', command], {
    stdio: 'inherit', env: { ...process.env, MOCK_SIDE: 'remote' },
  });
  process.exitCode = result.status ?? 1;
}

function scp() {
  const [target, path] = args.at(-1).split(':');
  assert.equal(target, 'deploy-example@your-ssh-alias');
  assert.ok(path.startsWith(`${root}/remote/`) && path.includes('/.deploy-lock/pi-air-deploy.'));
  copyFileSync(args.at(-2), path);
}

function curl() {
  assert.equal(args[0], '--disable');
  assert.ok(!args.includes('--location') && !args.includes('--insecure'));
  const url = new URL(args.at(-1));
  assert.equal(url.protocol, 'https:');
  const relay = url.pathname === '/health';
  const stagingMeta = 'wss://air-relay-stg.example.com';
  const expected = url.hostname === 'air-stg.example.com' && process.env.MOCK_USE_STAGING_META === '1'
    ? stagingMeta : process.env.MOCK_META ?? stagingMeta;
  writeFileSync(option('--output'), relay ? '{"ok":true}' : `<head><meta name="pi-air-default-relay-url" content="${expected}" />${process.env.MOCK_EXTRA_META ?? ''}</head>`);
  process.stdout.write((relay ? process.env.MOCK_RELAY_CODE : process.env.MOCK_PWA_CODE) ?? '200');
}

function docker() {
  const file = join(root, `${side}.json`);
  const db = JSON.parse(readFileSync(file, 'utf8'));
  const sync = () => writeFileSync(file, JSON.stringify(db));
  const localImage = ref => side === 'local' && /^sha256:[0-9a-f]{64}$/.test(ref)
    ? JSON.parse(readFileSync(join(root, ref), 'utf8')) : db.images[ref];
  const [group, action, ...params] = args;
  const ref = args.at(-1);
  if (group === 'buildx' && action === 'build') {
    assert.equal(side, 'local');
    const platform = option('--platform');
    if (args.includes('--iidfile')) {
      const id = `sha256:${createHash('sha256').update(option('--label') + option('-f')).digest('hex')}`;
      // 并行构建不争用同一份镜像清单。
      writeFileSync(join(root, id), JSON.stringify({ id, platform }));
      return writeFileSync(option('--iidfile'), id);
    }
    const name = option('-t');
    const id = createHash('sha256').update(`${name.split(':')[0]} ${platform} ${process.env.MOCK_BUILD ?? ''}`).digest('hex');
    db.images[name] = { id: `sha256:${id}`, platform };
    return sync();
  }
  if (group === 'image' && action === 'inspect') {
    const image = localImage(ref);
    if (!image) return error();
    return out(option('--format') === '{{.Id}}' ? image.id : image.platform);
  }
  if (group === 'image' && action === 'tag') {
    db.images[ref] = localImage(params[0]);
    return sync();
  }
  if (group === 'image' && action === 'rm') {
    delete db.images[ref];
    return sync();
  }
  if (group === 'image' && action === 'ls') {
    assert.equal(side, 'remote');
    return out(Object.entries(db.images).map(([name, image]) => `${name.replace(':', ' ')} ${image.id}`).join('\n'));
  }
  if (group === 'save') return out(JSON.stringify([ref, db.images[ref]]));
  if (group === 'load') {
    assert.equal(side, 'remote');
    const [name, image] = JSON.parse(readFileSync(0, 'utf8'));
    assert.ok(image?.id);
    db.images[name] = image;
    return sync();
  }
  if (group === 'container' && action === 'ls') {
    const filter = args.includes('--filter') ? option('--filter') : '';
    const project = filter.startsWith('label=com.docker.compose.project=') ? filter.split('=').at(-1) : undefined;
    const namePattern = filter.startsWith('name=') ? new RegExp(filter.slice('name='.length)) : undefined;
    assert.ok(!filter || project || namePattern, `unexpected container filter: ${filter}`);
    return out(Object.entries(db.containers).filter(([name, value]) =>
      (!project || value.project === project) && (!namePattern || namePattern.test(`/${name}`))).map(([name]) => name).join('\n'));
  }
  if (group === 'container' && action === 'inspect') {
    const container = db.containers[ref];
    if (!container) return error();
    const format = option('--format');
    const health = process.env.MOCK_HEALTH ?? container.health ?? 'healthy';
    if (format === '{{.Image}}') return out(container.image);
    if (format === '{{if .State.Health}}{{.State.Health.Status}}{{end}}') return out(health);
    assert.match(format, /\.State\.Status.*\.State\.Running.*\.Image.*com\.docker\.compose\.project.*com\.docker\.compose\.service/);
    assert.match(format, /\.NetworkSettings\.Ports.*\.HostConfig\.PortBindings/);
    const bindings = (map, rejectEmpty) => Object.entries(map ?? {}).flatMap(([port, entries]) =>
      entries?.length ? entries.map(entry => `${port} ${JSON.stringify(entry)}`) : (rejectEmpty ? [port] : []));
    return out([`${container.status ?? 'running'} ${container.running ?? true} ${health} ${container.image} ${container.project} ${container.service}`,
      ...bindings(container.ports, false), '--', ...bindings(container.portBindings, true)].join('\n'));
  }
  if (group === 'compose') {
    assert.equal(side, 'remote');
    if (action === 'version') {
      if (process.env.MOCK_STANDALONE === '1') return error();
      return out('Docker Compose version v2.39.4');
    }
    assert.equal(tool, process.env.MOCK_STANDALONE === '1' ? 'docker-compose' : 'docker');
    const project = option('--project-name');
    const config = Object.fromEntries(readFileSync(option('--env-file'), 'utf8').trim().split('\n').map((line) => line.split('=')));
    assert.equal(process.env.PI_AIR_DEFAULT_RELAY_URL, undefined, 'inherited env must not override Compose env file');
    assert.match(readFileSync(option('--file'), 'utf8'), new RegExp(`^name: ${project}\n`));
    if (args.includes('config')) return;
    const ports = [...readFileSync(option('--file'), 'utf8').matchAll(/"(127\.0\.0\.1):(\d+):3000"/g)];
    for (const flag of ['-d', '--no-deps', '--pull', '--wait']) assert.ok(args.includes(flag));
    assert.equal(option('--pull'), 'never');
    for (const service of args.slice(args.indexOf('--wait-timeout') + 2)) {
      const version = config[`${service.toUpperCase()}_VERSION`];
      const name = `${config.IMAGE_NAMESPACE}/pi-air-${service}-${config.DEPLOY_ENVIRONMENT}:${version}`;
      assert.ok(db.images[name]);
      const [, HostIp, HostPort] = ports[service === 'relay' ? 0 : 1];
      const portBindings = { '3000/tcp': [{ HostIp, HostPort }] };
      const container = { project, service, image: db.images[name].id, portBindings,
        ports: service === 'pwa' ? { ...portBindings, '8080/tcp': null } : portBindings };
      if (process.env.MOCK_RC_NEW_DRIFT === service) container.service = 'wrong-service';
      db.containers[`${project}-${service}`] = container;
    }
    return sync();
  }
  assert.fail(`unexpected docker invocation: ${args.join(' ')}`);
}

({ docker, 'docker-compose': docker, ssh, scp, curl })[tool]();
