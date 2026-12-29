import type { LookupAddress } from 'node:dns';
import type { IncomingMessage } from 'node:http';
import https from 'node:https';
import { isIP, type TcpSocketConnectOpts } from 'node:net';
import ipaddr from 'ipaddr.js';

const MAX_RESPONSE_BYTES = 4096;
const MAX_RESPONSE_HEADER_BYTES = 8192;
const IPV6_GLOBAL_UNICAST = ipaddr.IPv6.parseCIDR('2000::/3');
// ipaddr.js 2.2.0 尚未识别 RFC 9637 的文档地址。
const IPV6_DOCUMENTATION = ipaddr.IPv6.parseCIDR('3fff::/20');
const HTTP_DATE = /^(?:[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]+, \d{2}-[A-Za-z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]{3} [A-Za-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/;

export type PushEndpoint = { hostname: string; path: string };
export type PushResult = { status: number; retryAfterMs?: number } | { error: 'invalid' | 'network' | 'timeout' | 'rejected' };

type PushRequest = { headers: Record<string, string | number>; body: Buffer };

export function isPublicAddress(record: LookupAddress): boolean {
  const { address, family } = record ?? {};
  if (typeof address !== 'string' || address.includes('%') || isIP(address) !== family) return false;
  if (family === 4) return ipaddr.IPv4.parse(address).range() === 'unicast';
  if (family !== 6) return false;
  const ip = ipaddr.IPv6.parse(address);
  return ip.range() === 'unicast' && ip.match(IPV6_GLOBAL_UNICAST) && !ip.match(IPV6_DOCUMENTATION);
}

function retryAfter(response: IncomingMessage): number | undefined {
  // Node 的普通 headers 会折叠重复的 Retry-After，不能让歧义值控制退避。
  const values = response.headersDistinct['retry-after'];
  if (values?.length !== 1) return;
  const value = values[0].trim();
  if (/^\d+$/.test(value)) {
    const millis = Number(value) * 1000;
    return Number.isSafeInteger(millis) ? millis : undefined;
  }
  if (!HTTP_DATE.test(value)) return;
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
}

function readResponse(response: IncomingMessage, resolve: (result: PushResult) => void): void {
  const unavailable = () => resolve({ error: 'network' });
  const reject = () => { resolve({ error: 'rejected' }); response.destroy(); };
  response.on('error', unavailable);
  response.once('close', unavailable);
  const status = response.statusCode;
  if (status === undefined || !Number.isInteger(status) || status < 200 || status > 599 || (status >= 300 && status < 400)
    || Number(response.headers['content-length']) > MAX_RESPONSE_BYTES) {
    reject();
    return;
  }
  const retryAfterMs = retryAfter(response);
  let bytes = 0;
  response.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > MAX_RESPONSE_BYTES) reject();
  });
  response.once('end', () => resolve(retryAfterMs === undefined ? { status } : { status, retryAfterMs }));
}

export async function postWebPush(endpoint: PushEndpoint, target: LookupAddress, details: PushRequest,
  signal: AbortSignal, stopped: () => PushResult | undefined): Promise<PushResult> {
  // 不继承全局 Agent 的代理环境，也不复用任何连接。
  const agent = new https.Agent();
  try {
    return await new Promise<PushResult>((resolve) => {
      const reason = stopped();
      if (reason) { resolve(reason); return; }
      // 数字 IP 不再进入 DNS；SNI、证书校验与 HTTP Host 仍使用核准域名。
      const options: https.RequestOptions & Pick<TcpSocketConnectOpts, 'autoSelectFamily'> = {
        hostname: target.address, family: target.family, autoSelectFamily: false, port: 443,
        servername: endpoint.hostname, rejectUnauthorized: true, agent,
        method: 'POST', path: endpoint.path, headers: { ...details.headers, Host: endpoint.hostname },
        maxHeaderSize: MAX_RESPONSE_HEADER_BYTES, signal,
      };
      const request = https.request(options, (response) => readResponse(response, resolve));
      request.once('upgrade', (_response, socket) => {
        resolve({ error: 'rejected' });
        socket.destroy();
      });
      request.once('error', (error: NodeJS.ErrnoException) => {
        resolve({ error: error.code === 'HPE_HEADER_OVERFLOW' ? 'rejected' : error.code === 'ETIMEDOUT' ? 'timeout' : 'network' });
      });
      request.end(details.body);
    });
  } finally {
    agent.destroy();
  }
}
