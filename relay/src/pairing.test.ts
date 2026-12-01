import type WebSocket from 'ws';
import { describe, expect, it } from 'vitest';

import { Pairing } from './pairing.js';

const MAX_TTL_MS = 300_000;
const fakeSocket = (): WebSocket => ({}) as WebSocket;

describe('Pairing 自身上限', () => {
  it('接受超出 Relay 上限 1 秒的 offer，并在本地上限处失效', () => {
    let now = 1_000_000;
    const pairing = new Pairing(() => now);
    const host = fakeSocket();
    const connection = fakeSocket();
    const offer = { device: 'device', control: 'control', host, expiresAt: now + MAX_TTL_MS + 1_000 };
    expect(pairing.offer('CODE0001', offer)).toBe(true);

    const first = pairing.resolve(connection, 'owner', 'CODE0001', 'request-1');
    expect(first).toMatchObject({ device: 'device', control: 'control', expiresAt: now + MAX_TTL_MS });
    expect(pairing.check(first?.id, host, 'device', 'control', 'owner', connection)).toBe(connection);

    now += MAX_TTL_MS - 1;
    const second = pairing.resolve(connection, 'owner', 'CODE0001', 'request-2');
    expect(second?.expiresAt).toBe(now + 1);
    expect(pairing.check(second?.id, host, 'device', 'control', 'owner', connection)).toBe(connection);

    now += 1;
    expect(pairing.resolve(connection, 'owner', 'CODE0001', 'request-3')).toBeUndefined();
    expect(pairing.check(first?.id, host, 'device', 'control', 'owner', connection)).toBeUndefined();
    expect(pairing.check(second?.id, host, 'device', 'control', 'owner', connection)).toBeUndefined();
  });

  it('过期与 code 冲突仍拒绝，同 Host 重发会替换旧预约', () => {
    const now = 5_000_000;
    const pairing = new Pairing(() => now);
    const host = fakeSocket();
    const other = fakeSocket();
    const base = { device: 'device', control: 'control', host, expiresAt: now + 60_000 };
    expect(pairing.offer('CODE0001', base)).toBe(true);
    expect(pairing.offer('CODE0001', { ...base, host: other })).toBe(false);
    expect(pairing.offer('CODE0002', { ...base, expiresAt: now })).toBe(false);
    expect(pairing.offer('CODE0002', base)).toBe(true);

    const connection = fakeSocket();
    expect(pairing.resolve(connection, 'owner', 'CODE0001', 'request-1')).toBeUndefined();
    expect(pairing.resolve(connection, 'owner', 'CODE0002', 'request-2')?.device).toBe('device');
  });
});
