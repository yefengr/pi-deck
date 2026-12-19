import type { QuotaFailureReason } from '@pi-deck/protocol/control';

type Metadata = {
  phase?: 'proxy' | 'dns' | 'connect' | 'tls' | 'response' | 'auth';
  status?: number;
  viaProxy?: boolean;
};

export class QuotaRequestError extends Error {
  readonly phase?: Metadata['phase'];
  readonly status?: number;
  readonly viaProxy?: boolean;

  constructor(readonly reason: QuotaFailureReason, { phase, status, viaProxy }: Metadata = {}) {
    super('额度查询失败');
    this.phase = phase;
    this.status = status;
    this.viaProxy = viaProxy;
  }
}

export function quotaFailureReason(error: unknown): QuotaFailureReason {
  if (error instanceof QuotaRequestError) return error.reason;
  if (error instanceof Error && error.name === 'TimeoutError') return 'timeout';
  return 'query_failed';
}
