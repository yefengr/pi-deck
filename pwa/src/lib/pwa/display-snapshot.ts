import type { ProviderBinding, ProviderQuota, ProviderQuotaEvent } from '@pi-deck/protocol/control';
import type { SessionStatusExtension } from '@pi-deck/protocol/session';

/** 先比较接收时刻，同毫秒内以页面和页内序号稳定排序。不比较不同订阅的线上序号。 */
let page: string | undefined;
let sequence = 0;
export function displayOrder(at = Date.now()): string {
  page ??= crypto.randomUUID();
  return `${String(at).padStart(16, '0')}:${page}:${String(++sequence).padStart(16, '0')}`;
}

export type ModelDisplay = {
  provider?: string;
  modelId?: string;
  binding?: ProviderBinding;
  channelKind?: 'api_key' | 'codex';
  projectId?: string;
};
export type SavedExtension = Omit<SessionStatusExtension, 'key'>;
export type QuotaScope = { deviceId: string; pairedAt: string; projectId: string; groupId: string };
export type QuotaRow = {
  id: string;
  entry?: ProviderQuota;
  /** 同一批次内已有成功值时，失败原因与该成功值同时展示。 */
  failure?: Extract<ProviderQuota['value'], { kind: 'failed' }>['reason'];
  order?: string;
  successBatch?: string;
};
export type QuotaSnapshot = {
  projectId: string;
  groupId: string;
  batch: string;
  rows: QuotaRow[];
};
export type QuotaChange = {
  order: string;
  batch: string;
  update: Exclude<ProviderQuotaEvent['update'], { kind: 'closed' }>;
};
export type SessionDisplayFields = {
  modelDisplay?: ModelDisplay;
  quotaSnapshot?: QuotaSnapshot;
  displayMeta?: {
    pairedAt: string;
    statusOrder?: string;
    modelOrder?: string;
    thinkingOrder?: string;
    bindingOrder?: string;
    contextInvalidated?: string;
    quotaInvalidated?: string;
  };
};
