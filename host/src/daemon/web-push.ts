import { createECDH, ECDH } from 'node:crypto';
import dns from 'node:dns/promises';
import { addAbortListener } from 'node:events';
import { isIP } from 'node:net';
import { debuglog } from 'node:util';
import { notificationPayloadSchema } from '@pi-air/protocol/control';
import { generateRequestDetails, generateVAPIDKeys } from 'web-push';
import { isPublicAddress, postWebPush, type PushEndpoint, type PushResult } from './web-push-transport.js';

const FCM = 'fcm.googleapis.com';
const APPLE = 'web.push.apple.com';
const DEADLINE_MS = 10_000;
const MAX_ENDPOINT_BYTES = 2048;
const MAX_PAYLOAD_BYTES = 3 * 1024;
const MAX_ENCRYPTED_BYTES = 4096;
const DEBUG_SECTIONS = ['http', 'https', 'tls', 'net', 'dns'];
// http_ece 在加载时记住开关；Node/OpenSSL 调试也可能暴露请求或会话密钥。
const SENSITIVE_DEBUG_AT_LOAD = process.env.ECE_KEYLOG === '1' || Boolean(process.env.SSLKEYLOGFILE)
  || DEBUG_SECTIONS.some((section) => debuglog(section).enabled)
  || (process.env.NODE_DEBUG_NATIVE ?? '').toLowerCase().split(/[,\s]+/)
    .some((section) => DEBUG_SECTIONS.includes(section))
  || [...process.execArgv, process.env.NODE_OPTIONS ?? '']
    .some((arg) => /(?:^|[\s"'])--(?:trace[-_]tls|tls[-_]keylog)(?=$|[\s="'])/.test(arg));

type Subscription = { endpoint: string; p256dh: string; auth: string };
type VapidKeys = { publicKey: string; privateKey: string };

function parseEndpoint(value: unknown): PushEndpoint | undefined {
  if (typeof value !== 'string' || value.length > MAX_ENDPOINT_BYTES) return;
  // 在 URL 归一化之前排除路径跳转、空查询、片段和转义。
  const match = /^https:\/\/([a-z0-9.]+)(?::443)?(\/[a-z0-9._~:/-]+)$/i.exec(value);
  if (!match || match[0] !== value) return;
  const hostname = match[1].toLowerCase();
  const path = match[2];
  if (hostname === FCM) {
    const token = /^\/(?:fcm\/send|wp)\/([A-Za-z0-9._~:-]+)$/.exec(path)?.[1];
    if (!token || token === '.' || token === '..') return;
  } else if (hostname !== APPLE || !/^\/Q[A-Za-z0-9_-]+$/.test(path)) return;
  return { hostname, path };
}

function decodeKey(value: unknown, bytes: number): Buffer | undefined {
  if (typeof value !== 'string' || value.length !== Math.ceil(bytes * 4 / 3)) return;
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.length === bytes && decoded.toString('base64url') === value) return decoded;
}

function subscriptionEndpoint(value: Subscription): PushEndpoint | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Reflect.ownKeys(value).length !== 3
    || !['endpoint', 'p256dh', 'auth'].every((key) => Object.hasOwn(value, key))) return;
  const endpoint = parseEndpoint(value.endpoint);
  const publicKey = decodeKey(value.p256dh, 65);
  if (!endpoint || publicKey?.[0] !== 4 || !decodeKey(value.auth, 16)) return;
  try {
    ECDH.convertKey(publicKey, 'prime256v1');
    return endpoint;
  } catch { return; }
}

function validSubject(value: string): boolean {
  if (typeof value !== 'string' || !/^https:\/\/[^/?#@]+(?=[/?#]|$)/i.test(value) || /[\s\\#\x00-\x1f\x7f]/.test(value)) return false;
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.username || url.password) return false;
  // 不把 localhost 交给 web-push（它会写警告）；联系地址不用于网络请求。
  const hostname = url.hostname.replace(/\.$/, '');
  const address = hostname.replace(/^\[|\]$/g, '');
  const family = isIP(address);
  return family ? isPublicAddress({ address, family }) : hostname.includes('.') && !/\.(?:localhost|local)$/.test(hostname);
}

export function newVapidKeys(): VapidKeys {
  return generateVAPIDKeys();
}

export function validPushSubscription(sub: Subscription): boolean {
  return subscriptionEndpoint(sub) !== undefined;
}

async function sendOnce(sub: Subscription, keys: VapidKeys, subject: string, payload: string, ttl: number,
  signal: AbortSignal, stopped: () => PushResult | undefined): Promise<PushResult> {
  const endpoint = subscriptionEndpoint(sub);
  const publicKey = decodeKey(keys?.publicKey, 65);
  const privateKey = decodeKey(keys?.privateKey, 32);
  if (!endpoint || publicKey?.[0] !== 4 || !privateKey || !validSubject(subject)
    || !Number.isSafeInteger(ttl) || ttl < 0 || typeof payload !== 'string'
    || !payload.length || payload.length > MAX_PAYLOAD_BYTES || Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES) {
    return { error: 'invalid' };
  }
  let details: ReturnType<typeof generateRequestDetails>;
  try {
    if (!notificationPayloadSchema.safeParse(JSON.parse(payload)).success) return { error: 'invalid' };
    const vapid = createECDH('prime256v1');
    vapid.setPrivateKey(privateKey);
    if (!vapid.getPublicKey().equals(publicKey)) return { error: 'invalid' };
    details = generateRequestDetails({
      endpoint: `https://${endpoint.hostname}${endpoint.path}`,
      keys: { p256dh: sub.p256dh, auth: sub.auth },
    }, payload, {
      vapidDetails: { subject, publicKey: keys.publicKey, privateKey: keys.privateKey },
      TTL: ttl,
      contentEncoding: 'aes128gcm',
    });
  } catch { return { error: 'invalid' }; }
  if (!Buffer.isBuffer(details.body) || details.body.length > MAX_ENCRYPTED_BYTES) return { error: 'rejected' };
  const beforeLookup = stopped();
  if (beforeLookup) return beforeLookup;

  const records = await dns.lookup(endpoint.hostname, { all: true, order: 'verbatim' });
  const afterLookup = stopped();
  if (afterLookup) return afterLookup;
  if (!records.length) return { error: 'network' };
  if (!records.every(isPublicAddress)) return { error: 'rejected' };
  return postWebPush(endpoint, records[0], { headers: details.headers, body: details.body }, signal, stopped);
}

export async function sendWebPush(sub: Subscription, keys: VapidKeys, subject: string, payload: string, ttl: number,
  signal: AbortSignal): Promise<PushResult> {
  if (signal.aborted || SENSITIVE_DEBUG_AT_LOAD || process.env.ECE_KEYLOG === '1' || process.env.SSLKEYLOGFILE) {
    return { error: 'rejected' };
  }
  const timeout = new AbortController();
  const requestSignal = AbortSignal.any([signal, timeout.signal]);
  const deadline = performance.now() + DEADLINE_MS;
  const stopped = (): PushResult | undefined => signal.aborted ? { error: 'rejected' }
    : timeout.signal.aborted || performance.now() >= deadline ? { error: 'timeout' } : undefined;
  const timer = setTimeout(() => timeout.abort(), DEADLINE_MS);
  let subscription: ReturnType<typeof addAbortListener> | undefined;
  const cancelled = new Promise<PushResult>((resolve) => {
    subscription = addAbortListener(requestSignal, () => resolve(stopped() ?? { error: 'rejected' }));
  });
  try {
    const result = await Promise.race([cancelled, sendOnce(sub, keys, subject, payload, ttl, requestSignal, stopped)]);
    return stopped() ?? result;
  } catch {
    return stopped() ?? { error: 'network' };
  } finally {
    subscription?.[Symbol.dispose]();
    clearTimeout(timer);
  }
}
