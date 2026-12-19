import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseHttpProxyUrl } from '../proxy-url.js';
import { QuotaRequestError, quotaFailureReason } from './provider-quota-errors.js';
import { createQuotaTransport, type QuotaTransport } from './provider-quota-http.js';

export async function readQuotaProxy(agentDir: string, signal: AbortSignal): Promise<URL | undefined> {
  let settings: unknown;
  const invalid = () => new QuotaRequestError('connection_failed', { phase: 'proxy' });
  try {
    settings = JSON.parse(await readFile(join(agentDir, 'settings.json'), { encoding: 'utf8', signal }));
  } catch (error) {
    if (signal.aborted) throw new QuotaRequestError(quotaFailureReason(signal.reason));
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw invalid();
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw invalid();
  const value = (settings as { httpProxy?: unknown }).httpProxy;
  // 与 Pi 全局设置一致：未填写或只含空白视为未配置；无效值不回退到直连。
  if (value === undefined || (typeof value === 'string' && !value.trim())) return;
  const proxy = parseHttpProxyUrl(value);
  if (!proxy) throw invalid();
  return proxy;
}

export function createManagedQuotaTransport(agentDir: string): QuotaTransport {
  return async (url, headers, signal) => {
    const proxy = await readQuotaProxy(agentDir, signal);
    return createQuotaTransport({ proxy })(url, headers, signal);
  };
}
