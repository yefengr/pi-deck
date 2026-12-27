import { addAbortListener } from 'node:events';
import { Worker } from 'node:worker_threads';
import type { QuotaAuthInput, QuotaAuthResult } from '../worker/provider-quota-auth.js';
import { sdkEnvironment } from './environment.js';
import { QuotaRequestError, quotaFailureReason } from './provider-quota-errors.js';

const PROXY_ENV = /^(?:(?:http|https|all|no)_proxy|node_use_env_proxy)$/i;

function loadCodexCredentials(agentDir: string, id: string, revision: string, signal: AbortSignal) {
  const env = sdkEnvironment(process.env, agentDir);
  for (const key of Object.keys(env)) if (PROXY_ENV.test(key)) delete env[key];
  const workerData: QuotaAuthInput = { kind: 'provider-quota-auth', agentDir, id, revision };
  const worker = new Worker(new URL('../worker/main.js', import.meta.url), { env, workerData });
  return new Promise<Extract<QuotaAuthResult, { ok: true }>['credentials']>((resolve, reject) => {
    let result: QuotaAuthResult | undefined;
    const abort = addAbortListener(signal, () => worker.postMessage('abort'));
    worker.once('message', (message: QuotaAuthResult) => { result = message; });
    // 不将线程的原始异常发布到 Host；等待 exit 后才释放这次调用。
    worker.once('error', () => { result = undefined; });
    worker.once('exit', (code) => {
      abort[Symbol.dispose]();
      worker.removeAllListeners();
      if (code !== 0 || !result) reject(new QuotaRequestError('query_failed', { phase: 'auth' }));
      else if (result.ok) resolve(result.credentials);
      else reject(new QuotaRequestError(result.reason, result));
    });
  });
}

export async function loadManagedQuotaCredentials(
  agentDir: string, id: string, kind: 'codex' | 'deepseek' | 'sub2api', revision: string, signal: AbortSignal,
): Promise<{ token: string; accountId?: string } | undefined> {
  try {
    signal.throwIfAborted();
    const result = kind === 'codex'
      ? await loadCodexCredentials(agentDir, id, revision, signal)
      : await (await import('@yefengr/pi-provider-manager/managed')).quotaCredentials(agentDir, id, kind, revision, signal);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    if (signal.aborted) throw new QuotaRequestError(quotaFailureReason(signal.reason), { phase: 'auth' });
    if (error instanceof QuotaRequestError) throw error;
    throw new QuotaRequestError(quotaFailureReason(error), { phase: 'auth' });
  }
}
