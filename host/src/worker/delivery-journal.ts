import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { identitySchema, uuidSchema } from '@pi-deck/protocol/outer';
import { idSchema, MAX_ID_CHARS } from '@pi-deck/protocol/session';
import { assertDirectories } from './attachments/safe-files.js';

const MAX_RECORDS = 2048;
const MAX_BYTES = 4 * 1024 * 1024;
// JSON 转义后每个 UTF-16 码元最坏占 6 字节（孤立代理项被写成 \uXXXX）。
const WORST_ID = '\uD800'.repeat(MAX_ID_CHARS);
const fingerprint = z.string().regex(/^[0-9a-f]{64}$/u);
const identity = { owner: identitySchema, request: idSchema };
const change = z.discriminatedUnion('kind', [
  z.strictObject({ ...identity, kind: z.literal('intent'), fingerprint }),
  z.strictObject({ ...identity, kind: z.literal('committed'), id: idSchema, group: idSchema }),
  z.strictObject({ ...identity, kind: z.literal('cancelled') }),
  z.strictObject({ ...identity, kind: z.literal('handled') }),
]);
type RecordChange = z.infer<typeof change>;
export type Committed = { id: string; group: string };
export type DeliveryRecord = { fingerprint: string; committed?: Committed; cancelled?: boolean; handled?: true };

function rowBytes(row: unknown): number { return Buffer.byteLength(`${JSON.stringify(row)}\n`); }

/** 准入判断与容量判断共用同一组上界，保证字节拒绝都会被分类为"已满"。 */
// Owner 是固定长度的规范 Base64，序列化时不需要转义。
const OWNER_EXAMPLE = Buffer.alloc(32).toString('base64');
const WORST_INTENT_BYTES = rowBytes({ owner: OWNER_EXAMPLE, request: WORST_ID, kind: 'intent', fingerprint: '0'.repeat(64) });
const WORST_TERMINAL_BYTES = rowBytes({ owner: OWNER_EXAMPLE, request: WORST_ID, kind: 'committed', id: WORST_ID, group: WORST_ID });

/** 日志只记录幂等意图与已证实的投递终态，不保存正文。每槽单一持有者，保留直到会话终止。 */
export class DeliveryJournal {
  private readonly records = new Map<string, DeliveryRecord>();
  private readonly file?: string;
  private invalid = false;
  private identity?: { device: bigint; inode: bigint };
  /** 载入或写盘累计的行字节数，用于不再重读文件就能判断容量。 */
  private bytes = 0;
  /** 待决意图为其最坏终态行预留的字节数，终态成功落盘后释放。 */
  private reserved = 0;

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

  get atCapacity(): boolean {
    if (this.invalid) return false;
    if (this.records.size >= MAX_RECORDS) return true;
    // 内存日志没有磁盘上限；只有文件日志需要为新意图及其终态预留空间。
    return this.file !== undefined &&
      this.bytes + this.reserved + WORST_INTENT_BYTES + WORST_TERMINAL_BYTES > MAX_BYTES;
  }

  get(owner: string, request: string): DeliveryRecord | undefined {
    if (this.invalid) return undefined;
    return this.records.get(this.key(owner, request));
  }

  reserve(owner: string, request: string, value: string): boolean {
    return this.append({ kind: 'intent', owner, request, fingerprint: value });
  }

  settle(owner: string, request: string, committed?: Committed): boolean {
    return committed !== undefined && this.append({ kind: 'committed', owner, request, ...committed });
  }

  cancel(owner: string, request: string): boolean {
    return this.append({ kind: 'cancelled', owner, request });
  }

  markHandled(owner: string, request: string): boolean {
    return this.append({ kind: 'handled', owner, request });
  }

  private key(owner: string, request: string): string { return JSON.stringify([owner, request]); }

  /** 追加与载入共用的状态迁移校验；重复或逆向终态返回 undefined，不修改任何状态。 */
  private next(row: RecordChange): DeliveryRecord | undefined {
    const old = this.records.get(this.key(row.owner, row.request));
    if (row.kind === 'intent') return old || this.records.size >= MAX_RECORDS ? undefined : { fingerprint: row.fingerprint };
    if (!old || old.committed || old.cancelled || old.handled) return undefined;
    if (row.kind === 'committed') return { ...old, committed: { id: row.id, group: row.group } };
    return row.kind === 'handled' ? { ...old, handled: true } : { ...old, cancelled: true };
  }

  /** 单条待决意图的最坏终态行：id 与 group 各自可达最大转义长度。 */
  private headroom(owner: string, request: string): number {
    return rowBytes({ owner, request, kind: 'committed', id: WORST_ID, group: WORST_ID });
  }

  private remember(row: RecordChange, next: DeliveryRecord): void {
    this.records.set(this.key(row.owner, row.request), next);
    const headroom = this.headroom(row.owner, row.request);
    this.reserved += row.kind === 'intent' ? headroom : -headroom;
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
      for (const line of bytes.subarray(0, count - 1).toString('utf8').split('\n')) {
        const row = change.parse(JSON.parse(line));
        const next = this.next(row);
        if (!next) throw new Error('invalid delivery journal transition');
        this.remember(row, next);
      }
      this.bytes = count;
    } finally { closeSync(fd); }
  }

  private syncDirectory(path: string): void {
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }

  private append(row: RecordChange): boolean {
    if (this.invalid) return false;
    const parsed = change.safeParse(row);
    if (!parsed.success) return false;
    const validated = parsed.data;
    const next = this.next(validated);
    // 重复意图与重复/逆向终态只是普通拒绝：不写盘、不置无效，保留原记录。
    if (!next) return false;
    const size = rowBytes(validated);
    // 字节上限同样只是普通拒绝：新意图还须为自己和现有待决终态留出空间。
    if (validated.kind === 'intent' ? this.atCapacity : this.bytes + size > MAX_BYTES) return false;
    try {
      if (this.file) {
        const fd = this.open(constants.O_WRONLY | constants.O_APPEND | (this.identity ? 0 : constants.O_CREAT | constants.O_EXCL));
        try {
          const bytes = Buffer.from(`${JSON.stringify(validated)}\n`);
          // 日志只有一个持有者，外部长度变化会使内存状态无法再证明磁盘迁移合法。
          if (fstatSync(fd).size !== this.bytes) throw new Error('delivery journal size changed');
          if (writeSync(fd, bytes) !== bytes.length) throw new Error('incomplete delivery write');
          fsyncSync(fd);
        } finally { closeSync(fd); }
        // 首次创建的目录项也必须持久化，否则掉电后可能丢失去重意图。
        this.syncDirectory(dirname(this.file));
      }
    } catch { this.invalid = true; return false; }
    // 只有持久化成功后才更新内存；正常拒绝不影响原记录。
    this.remember(validated, next);
    this.bytes += size;
    return true;
  }
}
