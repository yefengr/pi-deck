import { lookup } from 'node:dns/promises';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { request, type RequestOptions } from 'node:https';
import { BlockList, isIP } from 'node:net';

const MAX_RESPONSE_BYTES = 256 * 1024;
const nonPublic = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['168.63.129.16', 32], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) nonPublic.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  nonPublic.addSubnet(address, prefix, 'ipv6');
}
const ipv6Global = new BlockList();
ipv6Global.addSubnet('2000::', 3, 'ipv6');

function hostnameOf(url: URL) {
  return url.hostname.replace(/^\[|\]$/g, '');
}

function publicAddress(address: string) {
  const family = isIP(address);
  if (family === 4) return !nonPublic.check(address, 'ipv4');
  return family === 6 && !address.includes('%') && ipv6Global.check(address, 'ipv6') && !nonPublic.check(address, 'ipv6');
}

export function httpsBase(raw: string): URL | undefined {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || /[?#]/.test(url.href)) return;
    const host = hostnameOf(url);
    if (isIP(host)) return publicAddress(host) ? url : undefined;
    const domain = host.replace(/\.$/, '');
    if (!domain.includes('.') || /(?:^|\.)(?:localhost|local|internal|home\.arpa)$/.test(domain)) return;
    return url;
  } catch {
    return undefined;
  }
}

export type QuotaTransport = (url: URL, headers: Record<string, string>, signal: AbortSignal) => Promise<unknown>;
type Resolve = (name: string, options: { all: true }) => Promise<{ address: string; family: number }[]>;
type Send = (url: URL, options: RequestOptions, onResponse: (response: IncomingMessage) => void) => ClientRequest;
const failed = () => new Error('额度查询失败');

async function readBody(response: IncomingMessage): Promise<unknown> {
  if (response.statusCode !== 200 || Number(response.headers['content-length']) > MAX_RESPONSE_BYTES) {
    response.destroy();
    throw failed();
  }
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of response) {
    size += chunk.length;
    if (size > MAX_RESPONSE_BYTES) throw failed();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
}

export function createQuotaTransport(resolve: Resolve = lookup, send: Send = request): QuotaTransport {
  return async (url, headers, signal) => {
    try {
      if (!httpsBase(url.href)) throw failed();
      signal.throwIfAborted();
      const host = hostnameOf(url);
      const ip = isIP(host);
      const addresses = ip ? [{ address: host }] : await resolve(host, { all: true });
      if (!addresses.length || addresses.some(({ address }) => !publicAddress(address))) throw failed();
      signal.throwIfAborted();
      return await new Promise((finish, reject) => {
        // TCP 只连已校验的 IP；Host、SNI 与证书校验仍使用配置中的站点名。
        const req = send(url, {
          hostname: addresses[0].address,
          ...(ip ? {} : { servername: host }),
          method: 'GET',
          agent: false,
          rejectUnauthorized: true,
          headers: { ...headers, Host: url.host, Accept: 'application/json' },
          signal,
        }, (response) => void readBody(response).then(finish, reject));
        req.once('error', reject);
        req.end();
      });
    } catch {
      throw failed();
    }
  };
}
