#!/usr/bin/env node
import { homedir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { agentDirectory, readRelayProxy, workerEnvironment } from '../daemon/environment.js';
import { executeLocal, parseLocal, type LocalCommand } from '../daemon/local.js';
import { serveLocal, tryLocal } from '../daemon/local-socket.js';
import {
  installService, serviceStatus, startService, stopService, uninstallService, type ServiceTarget,
} from '../daemon/macos-service.js';
import { rebindProject } from '../daemon/project-rebind.js';
import { ProjectLaunchBindings } from '../daemon/project-launch-bindings.js';
import { RelayLink, relayUrl } from '../daemon/relay.js';
import { DeckError, Store } from '../daemon/store.js';
import { Supervisor } from '../daemon/supervisor.js';

const HELP = `pi-deck [--data-dir PATH] [--agent-dir PATH] <命令>
  init | doctor | run [--relay URL] | status | ps | owners
  pair [--ttl 1..300] | revoke <shortid>
  project add <path> | project list | project remove <id> [--force]
  project rebind <id> [--apply]
  stop <slot-id|--all>
  service install|start|stop|status|uninstall [--label LABEL]
    install 可另外指定 [--relay URL] [--worker-env FILE]`;

const SERVICE_ACTIONS = new Set(['install', 'start', 'stop', 'status', 'uninstall']);
const projectIdSchema = z.string().uuid().refine((id) => id === id.toLowerCase());

type Flags = { ttl?: string; force?: boolean; all?: boolean };
function toLocal(args: readonly string[], options: Flags): LocalCommand {
  const [cmd, sub, third] = args;
  if (args.length === 1) {
    if (cmd === 'pair') {
      if (options.ttl !== undefined && !/^[1-9][0-9]{0,2}$/.test(options.ttl)) throw new DeckError('invalid_ttl');
      return parseLocal({ command: 'pair', ttlMs: options.ttl === undefined ? undefined : Number(options.ttl) * 1000 });
    }
    if (cmd === 'stop' && options.all) return parseLocal({ command: 'stop', id: '--all' });
    if (cmd === 'status' || cmd === 'ps' || cmd === 'owners' || cmd === 'doctor') return parseLocal({ command: cmd });
  }
  if (args.length === 2) {
    if (cmd === 'revoke') return parseLocal({ command: cmd, shortId: sub });
    if (cmd === 'stop' && !options.all) return parseLocal({ command: cmd, id: sub });
    if (cmd === 'project' && sub === 'list') return parseLocal({ command: 'project-list' });
  }
  if (args.length === 3 && cmd === 'project') {
    if (sub === 'add' && third) return parseLocal({ command: 'project-add', path: resolve(third) });
    if (sub === 'remove') return parseLocal({ command: 'project-remove', id: third, force: options.force ?? false });
  }
  throw new DeckError('invalid_command');
}

async function foreground(store: Store, agentDir: string, rawUrl: string): Promise<void> {
  const url = relayUrl(rawUrl);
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
  const link: RelayLink = new RelayLink(url, ctx, proxy);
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
    const restarting = supervisor.restart(unavailableProjects);
    void restarting.catch(fail);
  });
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({ allowPositionals: true, tokens: true, options: {
      'data-dir': { type: 'string' }, 'agent-dir': { type: 'string' }, relay: { type: 'string' },
      ttl: { type: 'string' }, force: { type: 'boolean' }, all: { type: 'boolean' }, help: { type: 'boolean' },
      label: { type: 'string' }, 'worker-env': { type: 'string' }, apply: { type: 'boolean' },
    } });
  } catch { throw new DeckError('invalid_command'); }
  const { values, positionals, tokens } = parsed;
  const [cmd, sub, id] = positionals;
  const rebindingProject = cmd === 'project' && sub === 'rebind';
  if (values.apply) {
    const applyTokens = tokens.filter((token) => token.kind === 'option' && token.name === 'apply');
    const idToken = tokens.filter((token) => token.kind === 'positional')[2];
    if (!rebindingProject || positionals.length !== 3 || values.help || applyTokens.length !== 1 ||
        !idToken || applyTokens[0]!.index < idToken.index) throw new DeckError('invalid_command');
  }
  if (values.help || !positionals.length) { process.stdout.write(`${HELP}\n`); return; }
  const installingService = cmd === 'service' && sub === 'install';
  if (values.ttl !== undefined && cmd !== 'pair') throw new DeckError('invalid_command');
  if (values.force && (cmd !== 'project' || sub !== 'remove')) throw new DeckError('invalid_command');
  if (values.all && cmd !== 'stop') throw new DeckError('invalid_command');
  if (values.relay !== undefined && cmd !== 'run' && !installingService) throw new DeckError('invalid_command');
  if (values.label !== undefined && cmd !== 'service') throw new DeckError('invalid_command');
  if (values['worker-env'] !== undefined && !installingService) throw new DeckError('invalid_command');
  const root = resolve(values['data-dir'] ?? process.env.PI_DECK_HOME ?? join(homedir(), '.pi-deck'));
  const agentDir = resolve(values['agent-dir'] ?? agentDirectory());
  const relay = values.relay ?? process.env.PI_DECK_RELAY_URL ?? 'ws://127.0.0.1:3000';
  let result: unknown;
  if (cmd === 'service') {
    if (positionals.length !== 2 || !SERVICE_ACTIONS.has(sub ?? '')) throw new DeckError('invalid_command');
    // 账户主目录只从系统账户信息取得，不能用于 LaunchAgents 的 HOME 被终端环境改写。
    const accountHome = userInfo().homedir;
    const serviceRoot = resolve(values['data-dir'] ?? process.env.PI_DECK_HOME ?? join(accountHome, '.pi-deck'));
    const serviceAgent = resolve(values['agent-dir'] ?? join(accountHome, '.pi', 'agent'));
    const target: ServiceTarget = {
      root: serviceRoot, agentDir: serviceAgent, label: values.label,
      dataDirExplicit: values['data-dir'] !== undefined, agentDirExplicit: values['agent-dir'] !== undefined,
    };
    if (sub === 'install') result = installService({ ...target, relay, workerEnvPath: values['worker-env'] });
    else if (sub === 'start') result = startService(target);
    else if (sub === 'stop') result = stopService(target);
    else if (sub === 'status') result = serviceStatus(target);
    else result = uninstallService(target);
  } else if (positionals.length === 1 && cmd === 'init') {
    const store = Store.init(root);
    try { result = { initialized: true, device_id: store.state.deviceId }; } finally { store.close(); }
  } else if (positionals.length === 1 && cmd === 'run') {
    const store = Store.open(root);
    try { await foreground(store, agentDir, relay); } finally { store.close(); }
    return;
  } else if (rebindingProject) {
    const projectId = projectIdSchema.safeParse(id);
    if (positionals.length !== 3 || !projectId.success) throw new DeckError('invalid_command');
    // 重绑不通过运行中的 Host 执行，只由持有离线登记锁的 CLI 操作。
    const store = Store.open(root);
    try { result = rebindProject(store, agentDir, projectId.data, values.apply ?? false); } finally { store.close(); }
  } else {
    const local = toLocal(positionals, values);
    const online = await tryLocal(root, local);
    if (online) result = online.result;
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
  const event = error instanceof DeckError && /^[a-z_]{1,64}$/.test(error.code) ? error.code : 'runtime_error';
  process.stderr.write(`${JSON.stringify({ error: event })}\n`);
  process.exitCode = 1;
});
