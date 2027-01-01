import { PROTOCOL_VERSION as WIRE_SESSION_VERSION } from '@pi-air/protocol/session';
import { MAX_FRAGMENT_BYTES, type ServerFrame } from '@pi-air/protocol/session';

type Snapshot = Extract<ServerFrame, { type: 'queued_message_state' }>;
type Item = Snapshot['items'][number];
type Scope = Pick<Snapshot, 'session_id' | 'leaf_id'>;
// PushQueue 的单端预算还包括帧头、Base64 和其他在途回执。
const ITEMS_BYTES = 4 * MAX_FRAGMENT_BYTES;

/** 单项转义后也可能超限。分片保持完整 Unicode 字符，不拆成多条可操作的消息。 */
export function* queueFrames(scope: Scope, revision: number, rows: Item[]): Generator<Snapshot> {
  let chunk = 0;
  const frame = (items: Item[], final: boolean): Snapshot => ({
    ...scope, protocol_version: WIRE_SESSION_VERSION, type: 'queued_message_state', snapshot_id: String(revision),
    chunk_index: chunk++, final, items,
  });
  let items: Item[] = [];
  let bytes = 0;
  for (const row of rows) {
    const size = Buffer.byteLength(JSON.stringify(row)) + 1;
    if (items.length && bytes + size > ITEMS_BYTES) {
      yield frame(items, false);
      items = [];
      bytes = 0;
    }
    if (size <= ITEMS_BYTES) {
      items.push(row);
      bytes += size;
      continue;
    }
    // 每个 UTF-16 单元经 JSON 转义最多六字节。
    const units = Math.floor(ITEMS_BYTES / 6);
    let offset = 0;
    while (row.text.length - offset > units) {
      let end = offset + units;
      const last = row.text.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end--;
      yield frame([{ ...row, text: row.text.slice(offset, end), more: true }], false);
      offset = end;
    }
    items = [{ ...row, text: row.text.slice(offset) }];
    bytes = ITEMS_BYTES;
  }
  yield frame(items, true);
}

/** 每个 Owner 只保留一份在发快照及一次刷新需求；慢端不能堆积整份正文。 */
export class QueuePublisher {
  private revision = 0;
  private readonly publishing = new Map<string, { refresh: boolean }>();
  private readonly dirty = new Set<string>();

  constructor(private readonly snapshot: (owner: string, revision: number) => Generator<Snapshot> | undefined,
    private readonly push: (owner: string, frame: Snapshot) => Promise<boolean>) {}

  forget(owner: string): void { this.publishing.delete(owner); this.dirty.delete(owner); }
  renew(owner: string): void { if (this.dirty.has(owner)) this.publish(owner); }

  publish(owner: string): void {
    const current = this.publishing.get(owner);
    if (current) { current.refresh = true; return; }
    const job = { refresh: false };
    this.publishing.set(owner, job);
    void this.send(owner, job);
  }

  private async send(owner: string, job: { refresh: boolean }): Promise<void> {
    try {
      do {
        job.refresh = false;
        const frames = this.snapshot(owner, ++this.revision);
        if (!frames) return;
        this.dirty.delete(owner);
        for (const frame of frames) {
          const accepted = await this.push(owner, frame);
          if (this.publishing.get(owner) !== job) return;
          if (!accepted) { this.dirty.add(owner); break; }
          if (job.refresh) break;
        }
      } while (job.refresh);
    } finally {
      if (this.publishing.get(owner) === job) this.publishing.delete(owner);
    }
  }
}
