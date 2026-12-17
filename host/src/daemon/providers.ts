import {
  authorizeProvider,
  quotaCredentials,
  readProviders,
  updateProviders,
  type Protection,
} from '@yefengr/pi-provider-manager/managed';
import {
  providerResultSchema,
  type ProviderOperation,
  type ProviderResult,
  type ProviderSnapshot,
} from '@pi-deck/protocol/control';

import { ProviderQuotas } from './provider-quota.js';

const PAGE_SIZE = 240;
function page(snapshot: ProviderSnapshot, start = 0): ProviderResult {
  const catalog = snapshot.catalog.slice(start, start + PAGE_SIZE);
  const next = start + catalog.length;
  return providerResultSchema.parse({
    snapshot: { ...snapshot, catalog },
    ...(next < snapshot.catalog.length ? { next } : {}),
  });
}
type Flow = { owner: string; channel: string; project: string; stop: () => void; confirm?: () => void; result?: ProviderResult };
const failed = { error: '授权未完成，请重试' };
export class ProviderManager {
  private flows = new Map<string, Flow>();
  private readonly queries = new Set<Pick<Flow, 'owner' | 'project' | 'stop'>>();
  private readonly quotas = new ProviderQuotas((id, kind, revision, signal) => quotaCredentials(this.dir, id, kind, revision, signal));
  constructor(
    private dir: string,
    private changed: () => void,
    private protection: () => Protection[],
    private login = authorizeProvider,
    private ttlMs = 300_000,
  ) {}
  invalidateProject(project: string) {
    for (const flow of [...this.flows.values(), ...this.queries]) if (flow.project === project) flow.stop();
  }
  revoke(owner: string) {
    for (const flow of [...this.flows.values(), ...this.queries]) if (flow.owner === owner) flow.stop();
  }
  async run(
    owner: string,
    channel: string,
    project: string,
    op: Exclude<ProviderOperation, { kind: 'save_default' }>,
    signal?: AbortSignal,
    check?: () => void,
  ): Promise<ProviderResult> {
    signal?.throwIfAborted();
    if (op.kind === 'read') return page(await readProviders(this.dir), op.offset);
    if (op.kind === 'quotas') {
      const controller = new AbortController();
      const stop = () => controller.abort();
      const query = { owner, project, stop };
      this.queries.add(query);
      signal?.addEventListener('abort', stop, { once: true });
      try {
        const snapshot = await readProviders(this.dir);
        controller.signal.throwIfAborted();
        check?.();
        const quotas = await this.quotas.read(snapshot, op.groupId, op.refresh === true, controller.signal);
        if (snapshot.revision !== (await readProviders(this.dir)).revision) return { error: '配置已变化，请刷新' };
        controller.signal.throwIfAborted();
        check?.();
        return providerResultSchema.parse({ groupId: op.groupId, quotas });
      } finally {
        signal?.removeEventListener('abort', stop);
        this.queries.delete(query);
      }
    }
    if (op.kind === 'update') {
      const snapshot = await updateProviders(this.dir, op.revision, op.mutation, () => {
        signal?.throwIfAborted();
        check?.();
        return this.protection();
      });
      this.quotas.invalidate();
      this.changed();
      return page(snapshot);
    }
    if (op.kind !== 'authorize') {
      const flow = this.flows.get(op.flowId);
      if (!flow || flow.owner !== owner || flow.channel !== channel || flow.project !== project) return failed;
      if (op.kind === 'cancel') {
        flow.stop();
        return { error: '已取消授权' };
      }
      flow.confirm?.();
      const result = flow.result ?? failed;
      if (!('authorization' in result)) flow.stop();
      return result;
    }
    const { flowId } = op;
    if (this.flows.has(flowId) || this.flows.size >= 8 || [...this.flows.values()].some((f) => f.owner === owner && f.channel === channel))
      return { error: '请先完成已有授权' };
    if (op.id && this.protection().some((p) => p.running)) return { error: '请等待运行结束再重新授权' };
    const controller = new AbortController();
    return new Promise((resolve) => {
      const stop = () => {
        if (controller.signal.aborted) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', stop);
        this.flows.delete(flowId);
        controller.abort();
        resolve(failed);
      };
      const flow: Flow = { owner, channel, project, stop };
      const timer = setTimeout(stop, this.ttlMs);
      timer.unref();
      signal?.addEventListener('abort', stop, { once: true });
      this.flows.set(flowId, flow);
      let codeSent = false;
      void this.login(
        this.dir,
        op.revision,
        op,
        (userCode, url) => {
          if (controller.signal.aborted) return;
          const result = providerResultSchema.parse({ authorization: { flowId, userCode, url } });
          codeSent = true;
          flow.result = result;
          resolve(result);
        },
        controller.signal,
        () => {
          check?.();
          return !op.id || !this.protection().some((p) => p.running);
        },
        () => new Promise<void>((confirm, reject) => {
          controller.signal.throwIfAborted();
          const cancel = () => reject(new Error('授权已取消'));
          controller.signal.addEventListener('abort', cancel, { once: true });
          flow.confirm = () => {
            controller.signal.removeEventListener('abort', cancel);
            delete flow.confirm;
            confirm();
          };
        }),
      )
        .then((snapshot) => {
          this.quotas.invalidate();
          this.changed();
          flow.result = page(snapshot);
        })
        .catch(() => {
          flow.result = failed;
        })
        .finally(() => {
          if (!flow.result || 'authorization' in flow.result) return;
          resolve(flow.result);
          if (!('snapshot' in flow.result) && !controller.signal.aborted && !codeSent) stop();
        });
    });
  }
}
