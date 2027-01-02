import type { FileTransferResult } from "./file-transfer-types";

export const FILE_CACHE_BYTES = 64 * 1024 * 1024;
const FILE_CACHE_ENTRIES = 64;
type Cached = { result: FileTransferResult; bytes: number; id: string; owner: FileTransferCache };

/** 页面共用一个 LRU；在途预留与已交给另一个会话待保存的结果都占预算。 */
export class FileMemoryPool {
  private readonly entries = new Set<Cached>();
  private readonly pending = new Map<FileTransferCache, number>();
  constructor(private readonly budget = FILE_CACHE_BYTES) {}

  reserve(owner: FileTransferCache, bytes: number): boolean {
    let used = bytes;
    let count = 1;
    for (const [other, size] of this.pending) if (other !== owner) { used += size; count++; }
    for (const entry of this.entries) { used += entry.bytes; count++; }
    const victims: Cached[] = [];
    for (const entry of this.entries) {
      if (used <= this.budget && count <= FILE_CACHE_ENTRIES) break;
      if (entry.owner.pinned(entry.id)) continue;
      victims.push(entry);
      used -= entry.bytes;
      count--;
    }
    if (used > this.budget || count > FILE_CACHE_ENTRIES) return false;
    this.pending.set(owner, bytes);
    for (const entry of victims) entry.owner.drop(entry.id);
    return true;
  }
  release(owner: FileTransferCache) { this.pending.delete(owner); }
  forget(entry: Cached) { this.entries.delete(entry); }
  touch(entry: Cached) { this.entries.delete(entry); this.entries.add(entry); }
  commit(owner: FileTransferCache, id: string, result: FileTransferResult): Cached {
    const bytes = this.pending.get(owner);
    if (bytes === undefined || bytes !== result.blob.size) throw new Error("Missing file reservation");
    this.pending.delete(owner);
    const entry = { id, owner, bytes, result };
    this.entries.add(entry);
    return entry;
  }
}

export class FileTransferCache {
  private readonly entries = new Map<string, Cached>();
  private readonly pins = new Map<string, number>();
  constructor(private readonly pool: FileMemoryPool, private readonly revoke: (url: string) => void,
    private readonly evict: (id: string) => void) {}

  pinned(id: string): boolean { return this.pins.has(id); }
  pin(id: string): void { this.pins.set(id, (this.pins.get(id) ?? 0) + 1); }
  unpin(id: string): void {
    const count = this.pins.get(id) ?? 0;
    if (count <= 1) this.pins.delete(id); else this.pins.set(id, count - 1);
  }
  touch(id: string): void {
    const entry = this.entries.get(id);
    if (entry) this.pool.touch(entry);
  }
  reserve(bytes: number) { return this.pool.reserve(this, bytes); }
  /** 持久件试听和整件下载可以并存，绝不占用或覆盖下载预留。 */
  playbackLease() { return new FileTransferCache(this.pool, this.revoke, () => {}); }
  move(id: string, to: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    entry.id = to;
    this.entries.set(to, entry);
  }
  drop(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    this.pool.forget(entry);
    this.revoke(entry.result.url);
    this.evict(id);
  }
  release(): void { this.pool.release(this); }
  commit(id: string, result: FileTransferResult): void { this.entries.set(id, this.pool.commit(this, id, result)); }
  reset(): void {
    for (const entry of this.entries.values()) {
      this.pool.forget(entry);
      this.revoke(entry.result.url);
    }
    this.entries.clear();
    this.pins.clear();
    this.release();
  }
}
