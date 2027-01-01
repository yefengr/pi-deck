#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { assertServiceAirPaths } from '../daemon/air-paths.js';
import { prepareAirPaths, readRelayProxy, resolveAirPaths, sdkEnvironment, workerEnvironment } from '../daemon/environment.js';
import { executeLocal, parseLocal, type LocalCommand } from '../daemon/local.js';
import { serveLocal, tryLocal } from '../daemon/local-socket.js';
import {
  defaultServiceDependencies, installService, migrateInstalledStore, serviceStatus, startService, stopService, uninstallService, type ServiceTarget,
} from '../daemon/macos-service.js';
import { readManagedManifest, type ManagedManifest } from '../daemon/managed-manifest.js';
import { rebindProject } from '../daemon/project-rebind.js';
import { ProjectLaunchBindings } from '../daemon/project-launch-bindings.js';
import { RelayLink, relayUrl } from '../daemon/relay.js';
import { AirError, Store } from '../daemon/store.js';
import { Supervisor } from '../daemon/supervisor.js';
import { warnLegacyWorkerEnvironment } from '../daemon/worker-env-notice.js';

const HELP = `pi-air [--data-dir PATH] [--agent-dir PATH] <命令>
  init | doctor | run [--relay URL | --managed-manifest PATH] | status | ps | owners
  pair [--ttl 1..300] | revoke <shortid>
  project add <path> | project list | project remove <id> [--force]
  project rebind <id> [--apply]
  stop <slot-id|--all>
  service install|start|stop|status|uninstall [--label LABEL]
    install 可另外指定 [--relay URL | --managed-manifest PATH]
    uninstall 停止并注销常驻服务，保留程序、命令入口和数据
  env --slot <id> <命令名> [--compare] | env --project <id> <命令名>
    --compare 和 --project 会运行一次登录 Shell 初始化脚本；不执行被查命令
  install <source> | list | remove <source>
  update --extensions | update <source> | config

PI_AIR_HOME 默认 ~/.pi-air，host/ 存放 Host 数据，agent/ 存放 Pi 用户配置。
覆盖目录时须同时指定 --data-dir 和 --agent-dir。扩展命令仅管理 Air 个人资源；
Pi 原生提示可能显示 pi 或 ~/.pi/agent/settings.json，实际配置默认在
~/.pi-air/agent/settings.json。维护结束后在会话中重载资源。`;

const EXTENSION_COMMANDS = new Set(['install', 'remove', 'list', 'config', 'update']);

/** 重建参数，避免 Pi 的自更新、项目授权及目录覆盖选项进入原生入口。 */
function extensionArgs(args: readonly string[]): string[] {
  const [command, source] = args;
  if (args.length === 1 && (command === 'config' || command === 'list')) {
    if (command === 'config' && !(process.stdin.isTTY && process.stdout.isTTY)) throw new AirError('tty_required');
    return [command, '--no-approve'];
  }
  if (args.length !== 2 || !source?.trim()) throw new AirError('invalid_command');
  if (command === 'update' && source === '--extensions') return ['update', '--extensions', '--no-approve'];
  if (source.trimStart().startsWith('-')) throw new AirError('invalid_command');
  if (command === 'install' || command === 'remove') return [command, source, '--no-approve'];
  if (command === 'update' && !['self', 'pi'].includes(source.trim())) return ['update', '--extension', source, '--no-approve'];
  throw new AirError('invalid_command');
}

const SERVICE_ACTIONS = new Set(['install', 'start', 'stop', 'status', 'uninstall']);
const projectIdSchema = z.string().uuid().refine((id) => id === id.toLowerCase());

type Flags = { ttl?: string; force?: boolean; all?: boolean; slot?: string; project?: string; compare?: boolean };
function toLocal(args: readonly string[], options: Flags): LocalCommand {
  const [cmd, sub, third] = args;
  if (args.length === 1) {
    if (cmd === 'pair') {
      if (options.ttl !== undefined && !/^[1-9][0-9]{0,2}$/.test(options.ttl)) throw new AirError('invalid_ttl');
      return parseLocal({ command: 'pair', ttlMs: options.ttl === undefined ? undefined : Number(options.ttl) * 1000 });
    }
    if (cmd === 'stop' && options.all) return parseLocal({ command: 'stop', id: '--all' });
    if (cmd === 'status' || cmd === 'ps' || cmd === 'owners' || cmd === 'doctor') return parseLocal({ command: cmd });
  }
  if (args.length === 2) {
    if (cmd === 'env' && (options.slot === undefined) !== (options.project === undefined)) {
      return parseLocal({ command: 'env', name: sub, slot: options.slot, project: options.project, compare: !!options.compare });
    }
    if (cmd === 'revoke') return parseLocal({ command: cmd, shortId: sub });
    if (cmd === 'stop' && !options.all) return parseLocal({ command: cmd, id: sub });
    if (cmd === 'project' && sub === 'list') return parseLocal({ command: 'project-list' });
  }
  if (args.length === 3 && cmd === 'project') {
    if (sub === 'add' && third) return parseLocal({ command: 'project-add', path: resolve(third) });
    if (sub === 'remove') return parseLocal({ command: 'project-remove', id: third, force: options.force ?? false });
  }
  throw new AirError('invalid_command');
}

function managedRun(root: string, agentDir: string, manifest: string, explicitPaths: boolean): ManagedManifest {
  const { uid, home, execPath, cliPath } = defaultServiceDependencies();
  const accountHome = realpathSync.native(home);
  const isolated = assertServiceAirPaths({ root, agentDir }, accountHome, uid);
  // 隔离 launchd 显式设置两条数据路径，并把运行 HOME 绑定到 Store。
  if (isolated && (!explicitPaths || process.env.HOME !== root)) throw new AirError('invalid_managed_manifest');
  return readManagedManifest({ root, agentDir, home: accountHome, isolated }, { execPath, cliPath, managedManifest: manifest });
}

async function foreground(store: Store, agentDir: string, source: string | ManagedManifest): Promise<void> {
  const route = typeof source === 'string' ? relayUrl(source) : source;
  const proxy = readRelayProxy(store.root);
  let stopping = false;
  const { ProjectLaunchInspector } = await import('../daemon/project-launch-inspect.js');
  const env = workerEnvironment(store.root, agentDir);
  const bindings = new ProjectLaunchBindings(store);
  const unavailableProjects = new Set<string>();
  const projectLaunch = new ProjectLaunchInspector({
    bindings, agentDir, env, available: (projectId) => !unavailableProjects.has(projectId),
  });
  const supervisor = new Supervisor(store, {
    agentDir, env,
    onEndpoint: () => link.syncEndpoints(),
    onSessionPush: (slotId, runtimeId, ownerId, ct) => link.pushSession(slotId, runtimeId, ownerId, ct),
    validateStart: (slots) => link.validateCapacity(slots),
    onError: (reason) => process.stderr.write(`${JSON.stringify({ event: 'worker_lifecycle_error', reason })}\n`),
  });
  // 先结算上一代进程，不能把残留的 ready/running 当成本次在线端点发布。
  await supervisor.settled;
  const { ProviderManager } = await import('../daemon/providers.js');
  const providers = new ProviderManager(agentDir, () => projectLaunch.invalidate(), () => supervisor.protection());
  bindings.onChange((projectId) => providers.invalidateProject(projectId));
  const ctx = { store, supervisor, agentDir, providers, projectLaunch, projectLaunchBindings: bindings,
    unavailableProjects, accepting: () => !stopping };
  const { fileAccess } = await import('../daemon/file-access.js');
  fileAccess(ctx);
  const link: RelayLink = new RelayLink(route, ctx, proxy);
  const service = await serveLocal(store.root, (cmd) => executeLocal(ctx, cmd, link));
  await new Promise<void>((done, fail) => {
    const stop = (signal: NodeJS.Signals) => {
      // 回查历史时懒加载的 Pi SDK 会注册 signal-exit。当前分发结束前摘掉监听，
      // 它会误判无人处理并重发信号，打断 Host 结算。下一次信号仍沿用原生退出行为。
      queueMicrotask(() => process.off(signal, stop));
      if (stopping) return;
      stopping = true;
      const closeLaunch = projectLaunch.close();
      providers.close();
      bindings.close();
      link.close();
      void Promise.all([closeLaunch, service.close(), supervisor.shutdown(), restarting]).then(() => done(), fail);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    link.start();
    providers.start();
    process.stderr.write('{"event":"host_listening"}\n');
    if (typeof source === 'string' && process.stdout.isTTY && process.stderr.isTTY) warnLegacyWorkerEnvironment(store.root);
    const restarting = supervisor.restart(unavailableProjects);
    void restarting.catch(fail);
  });
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({ allowPositionals: true, tokens: true, options: {
      'data-dir': { type: 'string' }, 'agent-dir': { type: 'string' }, relay: { type: 'string' },
      'managed-manifest': { type: 'string' },
      ttl: { type: 'string' }, force: { type: 'boolean' }, all: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
      extensions: { type: 'boolean' },
      label: { type: 'string' }, apply: { type: 'boolean' },
      slot: { type: 'string' }, project: { type: 'string' }, compare: { type: 'boolean' },
    } });
  } catch { throw new AirError('invalid_command'); }
  const { values, positionals, tokens } = parsed;
  const [cmd, sub, id] = positionals;
  const rebindingProject = cmd === 'project' && sub === 'rebind';
  if (values.apply) {
    const applyTokens = tokens.filter((token) => token.kind === 'option' && token.name === 'apply');
    const idToken = tokens.filter((token) => token.kind === 'positional')[2];
    if (!rebindingProject || positionals.length !== 3 || values.help || applyTokens.length !== 1 ||
        !idToken || applyTokens[0]!.index < idToken.index) throw new AirError('invalid_command');
  }
  if (values.help || !positionals.length) { process.stdout.write(`${HELP}\n`); return; }
  const installingService = cmd === 'service' && sub === 'install';
  if (values.ttl !== undefined && cmd !== 'pair') throw new AirError('invalid_command');
  if (values.force && (cmd !== 'project' || sub !== 'remove')) throw new AirError('invalid_command');
  if (values.all && cmd !== 'stop') throw new AirError('invalid_command');
  if (values.relay !== undefined && cmd !== 'run' && !installingService) throw new AirError('invalid_command');
  const manifest = values['managed-manifest'];
  if (manifest !== undefined && (values.relay !== undefined || cmd !== 'run' && !installingService ||
      tokens.filter(token => token.kind === 'option' && token.name === 'managed-manifest').length !== 1)) {
    throw new AirError('invalid_command');
  }
  if (manifest !== undefined && process.argv[1] !== defaultServiceDependencies().cliPath) throw new AirError('invalid_managed_manifest');
  if (values.label !== undefined && cmd !== 'service') throw new AirError('invalid_command');
  for (const name of ['slot', 'project', 'compare']) {
    const count = tokens.filter(token => token.kind === 'option' && token.name === name).length;
    if (count > 1 || (count && cmd !== 'env')) throw new AirError('invalid_command');
  }
  if (values.extensions && cmd !== 'update') throw new AirError('invalid_command');
  const commandIndex = tokens.find(token => token.kind === 'positional')!.index;
  const extension = EXTENSION_COMMANDS.has(cmd!) ? extensionArgs(process.argv.slice(2 + commandIndex)) : undefined;
  if (extension && tokens.some(t => t.index < commandIndex && (t.kind !== 'option' || !['agent-dir', 'data-dir'].includes(t.name)))) {
    throw new AirError('invalid_command');
  }
  const paths = resolveAirPaths({ dataDir: values['data-dir'], agentDir: values['agent-dir'], service: cmd === 'service' || cmd === 'migrate-store' });
  const { root, agentDir } = paths;
  const env = sdkEnvironment(process.env, agentDir);
  for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
  Object.assign(process.env, env);
  if (extension) {
    prepareAirPaths(paths);
    const sdk = await import('@earendil-works/pi-coding-agent');
    if (resolve(sdk.getAgentDir()) !== agentDir) throw new AirError('invalid_agent_dir');
    return sdk.main(extension);
  }
  const route = manifest === undefined
    ? { relay: values.relay ?? process.env.PI_AIR_RELAY_URL ?? 'ws://127.0.0.1:3000' }
    : { managedManifest: manifest };
  let result: unknown;
  if (cmd === 'migrate-store') {
    if (process.argv.length !== 4 || !sub || process.argv[1] !== defaultServiceDependencies().cliPath) throw new AirError('invalid_command');
    result = migrateInstalledStore({ root, agentDir, dataDirExplicit: false, agentDirExplicit: false }, sub);
  } else if (cmd === 'service') {
    if (positionals.length !== 2 || !SERVICE_ACTIONS.has(sub ?? '')) throw new AirError('invalid_command');
    const target: ServiceTarget = {
      root, agentDir, label: values.label,
      dataDirExplicit: values['data-dir'] !== undefined, agentDirExplicit: values['agent-dir'] !== undefined,
    };
    if (sub === 'install') {
      result = installService({ ...target, ...route });
      if (!manifest && process.stdout.isTTY && process.stderr.isTTY) warnLegacyWorkerEnvironment(root);
    } else if (sub === 'start') result = startService(target);
    else if (sub === 'stop') result = stopService(target);
    else if (sub === 'status') result = serviceStatus(target);
    else result = uninstallService(target);
  } else if (positionals.length === 1 && cmd === 'init') {
    prepareAirPaths(paths);
    const store = Store.init(root);
    try { result = { initialized: true, device_id: store.state.deviceId }; } finally { store.close(); }
  } else if (positionals.length === 1 && cmd === 'run') {
    const source = route.managedManifest === undefined ? route.relay : managedRun(root, agentDir, route.managedManifest,
      values['data-dir'] !== undefined && values['agent-dir'] !== undefined);
    const store = Store.open(root);
    try {
      store.assertStartable();
      await foreground(store, agentDir, source);
    } finally { store.close(); }
    return;
  } else if (rebindingProject) {
    const projectId = projectIdSchema.safeParse(id);
    if (positionals.length !== 3 || !projectId.success) throw new AirError('invalid_command');
    // 重绑不通过运行中的 Host 执行，只由持有离线登记锁的 CLI 操作。
    const store = Store.open(root);
    try { result = rebindProject(store, agentDir, projectId.data, values.apply ?? false); } finally { store.close(); }
  } else {
    const local = toLocal(positionals, values);
    if (local.command === 'env' && (local.compare || local.project)) process.stderr.write('正在请求独立诊断，将运行登录 Shell 初始化脚本。\n');
    const online = await tryLocal(root, local);
    if (online) result = online.result;
    else if (local.command === 'env') throw new AirError('host_offline');
    else {
      const store = Store.open(root);
      try {
        result = await executeLocal({ store, agentDir, unavailableProjects: new Set(), accepting: () => true }, local);
      } finally { store.close(); }
    }
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

main().catch((error: unknown) => {
  const event = error instanceof AirError && /^[a-z_]{1,64}$/.test(error.code) ? error.code : 'runtime_error';
  const message = event === 'state_migration_required' ? '请先停稳服务，用同一渠道安装包完成数据迁移；非渠道安装请按维护说明操作。'
    : event === 'state_migration_invalid' ? '无法核实迁移事务，请保持停机并保留原件、备份和事务记录。' : undefined;
  process.stderr.write(`${JSON.stringify({ error: event, message })}\n`);
  process.exitCode = 1;
});
