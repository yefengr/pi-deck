import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { identitySchema, uuidSchema } from '@pi-deck/protocol/outer';
import { idSchema } from '@pi-deck/protocol/session';
import { assertDirectories } from './attachments/safe-files.js';

const MAX_RECORDS = 2048;
const MAX_BYTES = 4 * 1024 * 1024;
const fingerprint = z.string().regex(/^[0-9a-f]{64}$/u);
const identity = { owner: identitySchema, request: idSchema };
const change = z.discriminatedUnion('kind', [
  z.strictObject({ ...identity, kind: z.literal('intent'), fingerprint }),
  z.strictObject({ ...identity, kind: z.literal('committed'), id: idSchema, group: idSchema }),
  z.strictObject({ ...identity, kind: z.literal('cancelled') }),
]);
type RecordChange = z.infer<typeof change>;
export type Committed = { id: string; group: string };
export type DeliveryRecord = { fingerprint: string; committed?: Committed; cancelled?: boolean };

/** 日志只记录幂等意图与已证实的原生引用，不保存正文。每槽单一持有者，保留直到会话终止。 */
export class DeliveryJournal {
  private readonly records = new Map<string, DeliveryRecord>();
  private readonly file?: string;
  private invalid = false;
  private identity?: { device: bigint; inode: bigint };

  constructor(root: string | undefined, session: string) {
    if (!root) return; // 单元装配允许无磁盘日志；实际 Host 总会传独立私有根。
    const folder = join(root, 'delivery');
    try {
      uuidSchema.parse(session);
      assertDirectories(root);
      try { mkdirSync(folder, { mode: 0o700 }); this.syncDirectory(root); }
      catch (reason) { if ((reason as NodeJS.ErrnoException).code !== 'EEXIST') throw reason; }
      const stat = lstatSync(folder);
      if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o700) throw new Error('invalid delivery directory');
      this.file = join(folder, `${session}.jsonl`);
      this.load();
    } catch { this.invalid = true; }
  }

  get atCapacity(): boolean { return this.records.size >= MAX_RECORDS; }

  get(owner: string, request: string): DeliveryRecord | undefined {
    if (this.invalid) return undefined;
    return this.records.get(this.key(owner, request));
  }

  reserve(owner: string, request: string, value: string): boolean {
    if (this.invalid || this.records.size >= MAX_RECORDS || this.get(owner, request)) return false;
    return this.append({ kind: 'intent', owner, request, fingerprint: value });
  }

  settle(owner: string, request: string, committed?: Committed): boolean {
    if (!committed || !this.get(owner, request)) return false;
    return this.append({ kind: 'committed', owner, request, ...committed });
  }

  cancel(owner: string, request: string): boolean {
    return this.get(owner, request) !== undefined && this.append({ kind: 'cancelled', owner, request });
  }

  private key(owner: string, request: string): string { return JSON.stringify([owner, request]); }

  private apply(row: RecordChange): void {
    const key = this.key(row.owner, row.request);
    const old = this.records.get(key);
    if (row.kind === 'intent') {
      if (old || this.records.size >= MAX_RECORDS) throw new Error('invalid delivery intent');
      this.records.set(key, { fingerprint: row.fingerprint });
    } else {
      if (!old || old.committed || old.cancelled) throw new Error('invalid delivery result');
      this.records.set(key, { ...old, ...(row.kind === 'committed' ? { committed: { id: row.id, group: row.group } } : { cancelled: true }) });
    }
  }

  private open(flags: number): number {
    const path = this.file!;
    assertDirectories(dirname(path));
    const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || stat.uid !== BigInt(process.getuid?.() ?? -1) ||
          (stat.mode & 0o7777n) !== 0o600n || stat.size > BigInt(MAX_BYTES) ||
          (this.identity && (stat.ino !== this.identity.inode || stat.dev !== this.identity.device))) throw new Error('unsafe delivery journal');
      this.identity = { device: stat.dev, inode: stat.ino };
      return fd;
    } catch (error) { closeSync(fd); throw error; }
  }

  private load(): void {
    let fd: number;
    try { fd = this.open(constants.O_RDONLY); }
    catch (reason) { if ((reason as NodeJS.ErrnoException).code === 'ENOENT') return; throw reason; }
    const bytes = Buffer.allocUnsafe(MAX_BYTES + 1);
    try {
      let count = 0;
      while (count < bytes.length) {
        const n = readSync(fd, bytes, count, bytes.length - count, count);
        if (n === 0) break;
        count += n;
      }
      if (!count) return;
      if (count > MAX_BYTES || bytes[count - 1] !== 10) throw new Error('incomplete delivery journal');
      for (const line of bytes.subarray(0, count - 1).toString('utf8').split('\n')) this.apply(change.parse(JSON.parse(line)));
    } finally { closeSync(fd); }
  }

  private syncDirectory(path: string): void {
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }

  private append(row: RecordChange): boolean {
    try {
      const validated = change.parse(row);
      if (this.file) {
        const fd = this.open(constants.O_WRONLY | constants.O_APPEND | (this.identity ? 0 : constants.O_CREAT | constants.O_EXCL));
        try {
          const bytes = Buffer.from(`${JSON.stringify(validated)}\n`);
          if (fstatSync(fd).size + bytes.length > MAX_BYTES) throw new Error('delivery journal is full');
          if (writeSync(fd, bytes) !== bytes.length) throw new Error('incomplete delivery write');
          fsyncSync(fd);
        } finally { closeSync(fd); }
        // 首次创建的目录项也必须持久化，否则掉电后可能丢失去重意图。
        this.syncDirectory(dirname(this.file));
      }
      this.apply(validated);
      return true;
    } catch { this.invalid = true; return false; }
  }
}
