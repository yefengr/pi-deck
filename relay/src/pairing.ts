import { randomUUID } from 'node:crypto';
import type WebSocket from 'ws';

const MAX_TTL_MS = 300_000;
const RESOLVE_LIMIT = 12;
const GLOBAL_RESOLVE_LIMIT = 8192;
const MAX_ATTEMPTS = 4096;
const MAX_ATTEMPTS_PER_OFFER = 32;

type Offer = { device: string; control: string; host: WebSocket; expiresAt: number };
type Attempt = Offer & { connection: WebSocket; owner: string; offer: Offer; requestId: string };
type Usage = { expiresAt: number; count: number };

export class Pairing {
  private offers = new Map<string, Offer>();
  private attempts = new Map<string, Attempt>();
  private connectionUsage = new Map<WebSocket, Usage>();
  private identityUsage = new Map<string, Usage>();
  private globalUsage?: Usage;

  constructor(private readonly now: () => number = Date.now) {}

  offer(code: string, offer: Offer): boolean {
    // 同一帧只取一次时间：裁剪与判断使用同一 now，超出 Relay 上限的部分由本地副本截断。
    const now = this.now();
    this.prune(now);
    if (offer.expiresAt <= now) return false;
    const occupied = this.offers.get(code);
    if (occupied && occupied.host !== offer.host) return false;
    // 每个设备只保留最近发布的一次配对，不延长旧预约。
    for (const [oldCode, oldOffer] of this.offers) if (oldOffer.host === offer.host) this.offers.delete(oldCode);
    for (const [id, a] of this.attempts) if (a.host === offer.host) this.attempts.delete(id);
    this.offers.set(code, { ...offer, expiresAt: Math.min(offer.expiresAt, now + MAX_TTL_MS) });
    return true;
  }

  resolve(connection: WebSocket, owner: string, code: string, requestId: string): (Offer & { id: string }) | undefined {
    this.prune();
    const offer = this.offers.get(code);
    if (offer) {
      for (const [id, a] of this.attempts) {
        if (a.offer === offer && a.connection === connection && a.requestId === requestId) return { ...offer, id };
      }
    }
    const now = this.now();
    if (!this.globalUsage || this.globalUsage.expiresAt <= now) this.globalUsage = { expiresAt: now + MAX_TTL_MS, count: 0 };
    if (this.globalUsage.count >= GLOBAL_RESOLVE_LIMIT) return undefined;
    const connectionUsage = this.connectionUsage.get(connection) ?? { expiresAt: now + MAX_TTL_MS, count: 0 };
    const identityUsage = this.identityUsage.get(owner) ?? { expiresAt: now + MAX_TTL_MS, count: 0 };
    if (connectionUsage.count >= RESOLVE_LIMIT || identityUsage.count >= RESOLVE_LIMIT) return undefined;
    connectionUsage.count++;
    identityUsage.count++;
    this.globalUsage.count++;
    this.connectionUsage.set(connection, connectionUsage);
    this.identityUsage.set(owner, identityUsage);
    if (!offer || this.attempts.size >= MAX_ATTEMPTS) return undefined;
    let count = 0;
    for (const a of this.attempts.values()) if (a.offer === offer) count++;
    if (count >= MAX_ATTEMPTS_PER_OFFER) return undefined;
    const id = randomUUID();
    this.attempts.set(id, { ...offer, connection, owner, offer, requestId });
    return { ...offer, id };
  }

  check(id: string | undefined, host: WebSocket, device: string, control: string, owner: string, connection?: WebSocket): WebSocket | undefined {
    if (id === undefined) return undefined;
    const a = this.attempts.get(id);
    if (!a || a.expiresAt <= this.now() || a.host !== host || a.device !== device || a.control !== control || a.owner !== owner) return undefined;
    return connection === undefined || a.connection === connection ? a.connection : undefined;
  }

  revoke(device: string): void {
    // 旧码不可由被撤销方重新预约；本机将同时清 offer。
    for (const [id, a] of this.attempts) if (a.device === device) this.attempts.delete(id);
    for (const [code, offer] of this.offers) if (offer.device === device) this.offers.delete(code);
    // 限速记录不随撤销清空。
  }

  remove(connection: WebSocket): void {
    this.connectionUsage.delete(connection);
    for (const [code, offer] of this.offers) if (offer.host === connection) this.offers.delete(code);
    for (const [id, a] of this.attempts) if (a.connection === connection || a.host === connection) this.attempts.delete(id);
  }

  prune(current = this.now()): void {
    const now = current;
    for (const [code, offer] of this.offers) if (offer.expiresAt <= now) this.offers.delete(code);
    for (const [id, a] of this.attempts) if (a.expiresAt <= now) this.attempts.delete(id);
    for (const [connection, usage] of this.connectionUsage) if (usage.expiresAt <= now) this.connectionUsage.delete(connection);
    for (const [owner, usage] of this.identityUsage) if (usage.expiresAt <= now) this.identityUsage.delete(owner);
  }
}
