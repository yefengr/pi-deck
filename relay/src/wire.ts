import { parseOuter, type OuterFrame } from '@pi-deck/protocol/outer';
import { JsonNumberToken, parseStrictJson } from './lossless-json.js';

export class WireError extends Error {}

export function parseJsonObject(text: string): Record<string, unknown> {
  const value = parseStrictJson(text);
  if (value === null || typeof value !== 'object' || Array.isArray(value) || value instanceof JsonNumberToken) {
    throw new WireError('expected object');
  }
  return value as Record<string, unknown>;
}

export function canonicalPublicKey(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(value) || Buffer.from(value, 'base64').toString('base64') !== value) {
    throw new WireError('invalid identity');
  }
  return value;
}

function exactNumbers(value: unknown): unknown {
  if (value instanceof JsonNumberToken) {
    // 线上 v3 数字只有非负安全整数。不允许舍入、指数、小数或 -0。
    if (!/^(?:0|[1-9][0-9]{0,15})$/.test(value.source)) throw new WireError('invalid integer');
    const number = Number(value.source);
    if (!Number.isSafeInteger(number)) throw new WireError('integer out of range');
    return number;
  }
  if (Array.isArray(value)) return value.map(exactNumbers);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, exactNumbers(v)]));
  return value;
}

export function parseInbound<D extends 'ownerToRelay' | 'hostToRelay'>(direction: D, text: string): OuterFrame<D> {
  return parseOuter(direction, exactNumbers(parseJsonObject(text)), Buffer.byteLength(text));
}

export function helloDirection(text: string): 'hostToRelay' | 'ownerToRelay' {
  return parseJsonObject(text).role === 'host' ? 'hostToRelay' : 'ownerToRelay';
}
