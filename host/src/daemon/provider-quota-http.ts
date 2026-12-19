import { addAbortListener } from 'node:events';
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import type { QuotaFailureReason } from '@pi-deck/protocol/control';
import { parseHttpProxyUrl } from '../proxy-url.js';
import { QuotaRequestError, quotaFailureReason } from './provider-quota-errors.js';

const MAX_RESPONSE_BYTES = 256 * 1024;

export function httpBase(raw: string): URL | undefined {
  const url = URL.parse(raw);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || /[?#]/.test(url.href)) return;
  return url;
}

export type QuotaTransport = (url: URL, headers: Record<string, string>, signal: AbortSignal) => Promise<unknown>;

function responseReason(status: number | undefined, codex: boolean): QuotaFailureReason {
  if (status === 401) return codex ? 'reauthorize' : 'invalid_key';
  if (status === 403) return 'forbidden';
  if (status === 407) return 'connection_failed';
  if (status === 429) return 'rate_limited';
  if (status && status >= 500 && status <= 599) return 'unavailable';
  return 'query_failed';
}

async function readBody(response: IncomingMessage, viaProxy: boolean, codex: boolean): Promise<unknown> {
  const status = response.statusCode;
  const metadata = { phase: 'response' as const, status, viaProxy };
  const invalid = () => new QuotaRequestError('invalid_data', metadata);
  if (status !== 200 || Number(response.headers['content-length']) > MAX_RESPONSE_BYTES) {
    response.destroy();
    throw status === 200 ? invalid() : new QuotaRequestError(responseReason(status, codex), metadata);
  }
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of response) {
    size += chunk.length;
    if (size > MAX_RESPONSE_BYTES) throw invalid();
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks, size).toString('utf8')); }
  catch { throw invalid(); }
}

class QuotaProxyAgent extends HttpsAgent {
  private pendingSocket?: ReturnType<HttpsAgent['createConnection']>;

  override createConnection(...args: Parameters<HttpsAgent['createConnection']>) {
    return this.pendingSocket = super.createConnection(...args);
  }

  override destroy() {
    // CONNECT 与目标 TLS 完成前，内置 Agent 尚未将套接字放入自身的连接池。
    this.pendingSocket?.destroy();
    super.destroy();
  }
}

function connectionFailure(error: unknown, viaProxy: boolean) {
  const { code, statusCode, proxyTunnelTimeout, syscall } = (error ?? {}) as {
    code?: string; statusCode?: number; proxyTunnelTimeout?: number; syscall?: string;
  };
  const tls = code === 'INVALID_PURPOSE' || (typeof code === 'string' && /^(?:ERR_(?:TLS|SSL)_|CERT_|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_)/.test(code));
  if (viaProxy && code === 'ERR_PROXY_TUNNEL') {
    const status = statusCode !== undefined && Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599 ? statusCode : undefined;
    return new QuotaRequestError(proxyTunnelTimeout ? 'timeout' : 'connection_failed', { phase: 'proxy', status, viaProxy });
  }
  if (tls) return new QuotaRequestError('connection_failed', { phase: 'tls', viaProxy });
  return new QuotaRequestError('connection_failed', { phase: !viaProxy && syscall === 'getaddrinfo' ? 'dns' : 'connect', viaProxy });
}

export function createQuotaTransport(options: { proxy?: URL } = {}): QuotaTransport {
  const viaProxy = options.proxy !== undefined;
  const proxy = options.proxy && parseHttpProxyUrl(options.proxy.href);
  return async (url, headers, signal) => {
    if (viaProxy && !proxy) throw new QuotaRequestError('connection_failed', { phase: 'proxy', viaProxy });
    if (!httpBase(url.href)) throw new QuotaRequestError('invalid_data', { phase: 'dns', viaProxy });
    const cancelledError = () => new QuotaRequestError(quotaFailureReason(signal.reason), { viaProxy });
    if (signal.aborted) throw cancelledError();
    let dispose = () => {};
    const cancelled = new Promise<never>((_, reject) => {
      const abort = addAbortListener(signal, () => reject(cancelledError()));
      dispose = () => abort[Symbol.dispose]();
    });
    let agent: HttpAgent | undefined;
    try {
      const secure = url.protocol === 'https:';
      const request = secure ? httpsRequest : httpRequest;
      // 即使直连也使用本次请求的 Agent，不继承进程的代理环境。
      agent = secure
        ? proxy ? new QuotaProxyAgent({ proxyEnv: { HTTPS_PROXY: proxy.href } }) : new HttpsAgent()
        : new HttpAgent(proxy && { proxyEnv: { HTTP_PROXY: proxy.href } });
      const outgoing = Object.fromEntries(Object.entries(headers).filter(([key]) => key.toLowerCase() !== 'proxy-authorization'));
      const codex = Object.keys(outgoing).some((key) => key.toLowerCase() === 'chatgpt-account-id');
      const body = new Promise<unknown>((finish, reject) => {
        const req = request(url, {
          method: 'GET',
          agent,
          rejectUnauthorized: true,
          headers: { ...outgoing, Host: url.host, Accept: 'application/json' },
          signal,
        }, (response) => void readBody(response, viaProxy, codex).then(finish, reject));
        req.once('error', reject);
        req.end();
      });
      return await Promise.race([body, cancelled]);
    } catch (error) {
      if (signal.aborted) throw cancelledError();
      if (error instanceof QuotaRequestError) throw error;
      throw connectionFailure(error, viaProxy);
    } finally {
      dispose();
      agent?.destroy();
    }
  };
}
