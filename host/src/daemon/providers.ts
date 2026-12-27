import type { authorizeProvider, Protection } from '@yefengr/pi-provider-manager/managed';
import {
  providerResultSchema,
  type ProviderOperation,
  type ProviderResult,
  type ProviderSnapshot,
} from '@pi-air/protocol/control';

import { ProviderQuotas } from './provider-quota.js';
import { ProviderQuotaSubscriptions, type QuotaPush } from './provider-quota-subscriptions.js';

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
const authorize: typeof authorizeProvider = async (dir, revision, account, onCode, signal, ...guards) => {
  const { authorizeProvider } = await import('@yefengr/pi-provider-manager/managed');
  signal.throwIfAborted();
  return authorizeProvider(dir, revision, account, onCode, signal, ...guards);
};
export class ProviderManager {
  private flows = new Map<string, Flow>();
  private readonly quotas: ProviderQuotas;
  private readonly subscriptions: ProviderQuotaSubscriptions;
  constructor(
    private dir: string,
    private changed: () => void,
    private protection: () => Protection[],
    private login = authorize,
    private ttlMs = 300_000,
  ) {
    this.quotas = new ProviderQuotas(dir, (change) => this.subscriptions.changed(change));
    this.subscriptions = new ProviderQuotaSubscriptions(this.quotas);
  }
  start(): void {
    this.quotas.start();
  }
  close(): void {
    this.subscriptions.close();
    this.quotas.close();
    for (const flow of this.flows.values()) flow.stop();
  }
  invalidateProject(project: string) {
    this.subscriptions.invalidateProject(project);
    for (const flow of this.flows.values()) if (flow.project === project) flow.stop();
  }
  revoke(owner: string) {
    this.subscriptions.revoke(owner);
    for (const flow of this.flows.values()) if (flow.owner === owner) flow.stop();
  }
  async run(
    owner: string,
    channel: string,
    project: string,
    op: Exclude<ProviderOperation, { kind: 'save_default' }>,
    signal?: AbortSignal,
    check?: () => void,
    push?: QuotaPush,
  ): Promise<ProviderResult> {
    signal?.throwIfAborted();
    if (op.kind === 'read') {
      const { readProviders } = await import('@yefengr/pi-provider-manager/managed');
      signal?.throwIfAborted();
      return page(await readProviders(this.dir), op.offset);
    }
    if (op.kind === 'quotas') return this.subscriptions.run(owner, channel, project, op, signal, check, push);
    if (op.kind === 'update') {
      const { updateProviders } = await import('@yefengr/pi-provider-manager/managed');
      signal?.throwIfAborted();
      const snapshot = await updateProviders(this.dir, op.revision, op.mutation, () => {
        signal?.throwIfAborted();
        check?.();
        return this.protection();
      });
      this.quotas.configurationChanged();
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
          this.quotas.configurationChanged();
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
