#!/usr/bin/env node
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { agentDirectory, workerEnvironment } from '../daemon/environment.js';
import { executeLocal, parseLocal, type LocalCommand } from '../daemon/local.js';
import { serveLocal, tryLocal } from '../daemon/local-socket.js';
import { RelayLink, relayUrl } from '../daemon/relay.js';
import { DeckError, Store } from '../daemon/store.js';
import { Supervisor } from '../daemon/supervisor.js';

const HELP = `pi-deck [--data-dir PATH] [--agent-dir PATH] [--relay URL] <命令>
  init | doctor | run | status | ps | owners
  pair [--ttl 1..300] | revoke <shortid>
  project add <path> | project list | project remove <id> [--force]
  stop <slot-id|--all>`;

type Flags = { ttl?: string; force?: boolean; all?: boolean };
function toLocal(args: readonly string[], options: Flags): LocalCommand {
  const [cmd, sub, third] = args;
  if (options.ttl !== undefined && cmd !== 'pair') throw new DeckError('invalid_command');
  if (options.force && (cmd !== 'project' || sub !== 'remove')) throw new DeckError('invalid_command');
  if (options.all && cmd !== 'stop') throw new DeckError('invalid_command');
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
  let stopping = false;
  const supervisor = new Supervisor(store, {
    agentDir, env: workerEnvironment(store.root, agentDir),
    onEndpoint: () => link.syncEndpoints(),
    onSessionPush: (slotId, runtimeId, ownerId, ct) => link.pushSession(slotId, runtimeId, ownerId, ct),
    validateStart: (slots) => link.validateCapacity(slots),
    onError: () => process.stderr.write('{"event":"worker_lifecycle_error"}\n'),
  });
  const ctx = { store, supervisor, agentDir, unavailableProjects: new Set<string>(), accepting: () => !stopping };
  const link: RelayLink = new RelayLink(relayUrl(rawUrl), ctx);
  const service = await serveLocal(store.root, (cmd) => executeLocal(ctx, cmd, link));
  await new Promise<void>((done, fail) => {
    const stop = () => {
      if (stopping) return;
      stopping = true;
      link.close();
      void Promise.all([service.close(), supervisor.shutdown()]).then(() => done(), fail);
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    link.start();
    process.stderr.write('{"event":"host_listening"}\n');
  });
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({ allowPositionals: true, options: {
      'data-dir': { type: 'string' }, 'agent-dir': { type: 'string' }, relay: { type: 'string' },
      ttl: { type: 'string' }, force: { type: 'boolean' }, all: { type: 'boolean' }, help: { type: 'boolean' },
    } });
  } catch { throw new DeckError('invalid_command'); }
  const { values, positionals } = parsed;
  if (values.help || !positionals.length) { process.stdout.write(`${HELP}\n`); return; }
  const root = resolve(values['data-dir'] ?? process.env.PI_DECK_HOME ?? join(homedir(), '.pi-deck'));
  const agentDir = resolve(values['agent-dir'] ?? agentDirectory());
  const [cmd] = positionals;
  const relay = values.relay ?? process.env.PI_DECK_RELAY_URL ?? 'ws://127.0.0.1:3000';
  let result: unknown;
  if (positionals.length === 1 && cmd === 'init') {
    const store = Store.init(root);
    try { result = { initialized: true, device_id: store.state.deviceId }; } finally { store.close(); }
  } else if (positionals.length === 1 && cmd === 'run') {
    const store = Store.open(root);
    try { await foreground(store, agentDir, relay); } finally { store.close(); }
    return;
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
