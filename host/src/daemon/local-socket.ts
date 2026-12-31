import { chmodSync, lstatSync, realpathSync, unlinkSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { HOST_EXIT_TIMEOUT_MS } from '../lifecycle-timeouts.js';
import { parseLocal, type LocalCommand } from './local.js';
import { AirError } from './store.js';

const SOCKET_FILE = 'air.sock';
const MAX_REQUEST_BYTES = 16 * 1024;
const MAX_REPLY_BYTES = 4 * 1024 * 1024;
const IO_TIMEOUT_MS = 15_000;
const MAX_PEERS = 32;
function commandTimeout(command: LocalCommand): number {
  if (command.command === 'env') return 30_000;
  return command.command === 'stop' || (command.command === 'project-remove' && command.force)
    ? HOST_EXIT_TIMEOUT_MS : IO_TIMEOUT_MS;
}

function errno(err: unknown): string | undefined { return (err as NodeJS.ErrnoException | undefined)?.code; }
function inspect(root: string): string | undefined {
  const path = join(root, SOCKET_FILE);
  try {
    const dir = lstatSync(root);
    if (!dir.isDirectory() || realpathSync(root) !== root || (dir.mode & 0o7777) !== 0o700 || dir.uid !== process.getuid?.()) throw new AirError('unsafe_data_dir');
    const entry = lstatSync(path);
    if (!entry.isSocket() || entry.uid !== process.getuid?.()) throw new AirError('unsafe_socket');
    return path;
  } catch (error) {
    if (errno(error) === 'ENOENT') return undefined;
    throw error;
  }
}

export async function serveLocal(root: string, execute: (cmd: LocalCommand) => Promise<unknown>): Promise<{ close(): Promise<void> }> {
  const path = join(root, SOCKET_FILE);
  // 调用方已持有 Store 独占锁，只有该锁的新持有者可清理前一代 socket。
  if (inspect(root)) unlinkSync(path);
  const peers = new Set<Socket>();
  const active = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on('error', () => socket.destroy());
    if (peers.size >= MAX_PEERS) return socket.destroy();
    peers.add(socket);
    socket.on('close', () => { peers.delete(socket); active.delete(socket); });
    socket.setTimeout(IO_TIMEOUT_MS, () => socket.destroy());
    const parts: Buffer[] = [];
    let bytes = 0;
    let done = false;
    socket.on('data', (chunk: Buffer) => {
      if (done || (bytes += chunk.byteLength) > MAX_REQUEST_BYTES) {
        socket.destroy();
        return;
      }
      parts.push(chunk);
    });
    socket.once('end', () => {
      if (done || socket.destroyed) return;
      done = true;
      active.add(socket);
      void Promise.resolve().then(() => {
        const command = parseLocal(JSON.parse(Buffer.concat(parts).toString('utf8')));
        socket.setTimeout(commandTimeout(command));
        return execute(command);
      })
        .then(
          (result) => reply(socket, { ok: true, result }),
          (error: unknown) => reply(socket, { ok: false, error: error instanceof AirError ? error.code : 'runtime_error' }),
        );
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => { server.off('error', reject); resolve(); });
    });
    chmodSync(path, 0o600);
  } catch {
    server.close();
    throw new AirError('local_socket_unavailable');
  }
  return { close: () => new Promise<void>((resolve) => {
    for (const peer of peers) if (!active.has(peer)) peer.destroy();
    const deadline = setTimeout(() => { for (const peer of active) peer.destroy(); }, HOST_EXIT_TIMEOUT_MS).unref();
    server.close(() => { clearTimeout(deadline); resolve(); });
  }) };
}

function reply(socket: Socket, value: unknown): void {
  if (socket.destroyed) return;
  const text = JSON.stringify(value);
  socket.end(Buffer.byteLength(text) <= MAX_REPLY_BYTES ? text : '{"ok":false,"error":"capacity"}');
}

export async function tryLocal(root: string, command: LocalCommand): Promise<{ result: unknown } | undefined> {
  const path = inspect(root);
  if (!path) return undefined;
  return new Promise((resolve, reject) => {
    let completed = false;
    let connected = false;
    const socket = connect(path);
    socket.setTimeout(commandTimeout(command), () => socket.destroy(new AirError('local_socket_timeout')));
    socket.once('connect', () => {
      connected = true;
      socket.end(JSON.stringify(command));
    });
    let bytes = 0;
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => {
      if ((bytes += chunk.length) > MAX_REPLY_BYTES) return socket.destroy(new AirError('capacity'));
      chunks.push(chunk);
    });
    socket.once('error', (error) => {
      completed = true;
      if (!connected && ['ECONNREFUSED', 'ENOENT'].includes(errno(error) ?? '')) resolve(undefined);
      else reject(error instanceof AirError ? error : new AirError('local_socket_unavailable'));
    });
    socket.once('end', () => {
      if (completed) return;
      completed = true;
      try {
        const reply = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { ok?: boolean; result?: unknown; error?: string };
        if (reply.ok === true) resolve({ result: reply.result });
        else reject(new AirError(typeof reply.error === 'string' && /^[a-z_]{1,64}$/.test(reply.error) ? reply.error : 'local_socket_unavailable'));
      } catch { reject(new AirError('local_socket_unavailable')); }
    });
    socket.once('close', () => { if (!completed) reject(new AirError('local_socket_unavailable')); });
  });
}
