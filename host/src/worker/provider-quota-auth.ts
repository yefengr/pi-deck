import { setGlobalProxyFromEnv } from 'node:http';
import type { MessagePort } from 'node:worker_threads';
import type { quotaCredentials } from '@yefengr/pi-provider-manager/managed';
import { QuotaRequestError, quotaFailureReason } from '../daemon/provider-quota-errors.js';
import { readQuotaProxy } from '../daemon/provider-quota-network.js';

export const QUOTA_AUTH_THREAD = 'provider-quota-auth';
export type QuotaAuthInput = { kind: typeof QUOTA_AUTH_THREAD; agentDir: string; id: string; revision: string };
export type QuotaAuthResult = { ok: true; credentials: Awaited<ReturnType<typeof quotaCredentials>> } |
  { ok: false; reason: QuotaRequestError['reason']; phase?: QuotaRequestError['phase']; status?: number; viaProxy?: boolean };

function authStatus(status: number, viaProxy: boolean) {
  const reason = status === 401 ? 'reauthorize' : status === 403 ? 'forbidden'
    : status === 407 ? 'connection_failed' : status === 429 ? 'rate_limited'
    : status >= 500 && status <= 599 ? 'unavailable' : 'query_failed';
  return new QuotaRequestError(reason, { phase: 'auth', status, viaProxy });
}

export async function runQuotaAuthThread(input: QuotaAuthInput, port: MessagePort): Promise<void> {
  const controller = new AbortController();
  const { signal } = controller;
  port.once('message', () => controller.abort());
  const fetch = globalThis.fetch;
  let restoreProxy: (() => void) | undefined;
  let failure: QuotaRequestError | undefined;
  let result: QuotaAuthResult;
  try {
    // 供应商管理会加载 SDK；只在独立额度线程内导入，普通 Worker 先初始化登录环境。
    const { quotaCredentials } = await import('@yefengr/pi-provider-manager/managed');
    const proxy = await readQuotaProxy(input.agentDir, signal);
    if (proxy) restoreProxy = setGlobalProxyFromEnv({ HTTP_PROXY: proxy.href, HTTPS_PROXY: proxy.href });
    // SDK 可能将上游异常收敛成无凭据，只在本线程观察固定失败分类；不自行请求或解析 OAuth。
    globalThis.fetch = async (request, init) => {
      try {
        const response = await fetch(request, { ...init, redirect: 'error' });
        if (!response.ok) failure = authStatus(response.status, Boolean(proxy));
        return response;
      } catch (error) {
        failure = new QuotaRequestError('connection_failed', { phase: 'connect', viaProxy: Boolean(proxy) });
        throw error;
      }
    };
    const credentials = await quotaCredentials(input.agentDir, input.id, 'codex', input.revision, signal);
    if (!credentials && failure) throw failure;
    result = { ok: true, credentials };
  } catch (error) {
    const fixed = error instanceof QuotaRequestError ? error : failure;
    result = { ok: false, reason: fixed?.reason ?? quotaFailureReason(error),
      phase: fixed?.phase ?? 'auth', status: fixed?.status, viaProxy: fixed?.viaProxy };
  } finally {
    globalThis.fetch = fetch;
    restoreProxy?.();
  }
  // quotaCredentials 已等待 settleCredentialWrites，关闭端口后线程可自然退出。
  try { port.postMessage(result); }
  finally { port.close(); }
}
