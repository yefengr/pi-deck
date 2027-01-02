import { expect, test } from 'vitest';
import { decodeOuter, encodeOuter, LIMITS, PROTOCOL_VERSION, type HostRoute, type OwnerRoute } from './index.js';
import { CONTROL_VERSION, decodeControlRequest, decodePairOk, encodeControlRequest, encodeControlResponse, encodePairOk, MAX_CONTROL_PAGE_ITEMS, matchesControlResponse } from '../control/index.js';
import { decodeClientFrameV2 } from '../session/index.js';

const owner = 'AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=';
const device = 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=';
const uuid = (seq: number) => `10000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
const control = { kind: 'control', control_runtime_id: uuid(1) } as const;
const session = { kind: 'session', endpoint_id: uuid(2), runtime_instance_id: uuid(3) } as const;
const route: OwnerRoute = { type: 'route', device_id: device, purpose: 'control', target: control, route_id: 'r1', traffic_class: 'control', ct: 'opaque text, not an inner payload' };
const start = { type: 'start_slot', control_version: CONTROL_VERSION, request_id: 'req', channel_id: 'tab-x', project_id: uuid(4) } as const;
const parse = (direction: Parameters<typeof decodeOuter>[0], frame: unknown) => decodeOuter(direction, JSON.stringify(frame));
const length = (text: string) => new TextEncoder().encode(text).length;

test('hello accepts only Outer 5 and rejects unknown role, fields, and noncanonical keys', () => {
  expect(PROTOCOL_VERSION).toBe(5);
  for (const [dir, role] of [['ownerToRelay', 'owner'], ['hostToRelay', 'host']] as const) {
    const hello = { type: 'hello', protocol_version: PROTOCOL_VERSION, role, pubkey: owner };
    expect(parse(dir, hello)).toEqual(hello);
    expect(() => parse(dir, { ...hello, protocol_version: 4 })).toThrow(expect.objectContaining({ code: 'version' }));
    for (const invalid of [{ role: 'worker' }, { endpoint_id: uuid(2) }, { pubkey: `${owner.slice(0, -2)}J=` }]) {
      expect(() => parse(dir, { ...hello, ...invalid })).toThrow();
    }
  }
});

const versions = { control_version: CONTROL_VERSION, session_version: 3 };
const discovery = { ...versions, host_build: 0 };
const offline = { type: 'device_state', device_id: device, online: false };
const unresolved = { type: 'pairing_target', in_reply_to: 'req', found: false };

test('discovery metadata is mandatory, integer-bounded and limited to visible branches', () => {
  const snapshot = { type: 'device_snapshot', control_runtime_id: uuid(1), acl_revision: 0, authorized_owner_ids: [owner], endpoints: [] };
  const online = { ...offline, online: true, control_runtime_id: uuid(1), endpoints: [] };
  const target = { type: 'pairing_target', in_reply_to: 'req', device_id: device, control_runtime_id: uuid(1), pair_attempt_id: uuid(7) };
  for (const [dir, base, metadata] of [
    ['hostToRelay', snapshot, discovery], ['relayToOwner', online, discovery], ['relayToOwner', target, versions],
    ['relayToOwner', { type: 'relay_info', version: 'dev' }, { relay_build: 0 }],
  ] as const) {
    const full = { ...base, ...metadata };
    expect(parse(dir, full)).toEqual(full);
    for (const key of Object.keys(metadata)) {
      const minimum = key.endsWith('_version') ? 1 : 0;
      expect(parse(dir, { ...full, [key]: Number.MAX_SAFE_INTEGER })).toMatchObject({ [key]: Number.MAX_SAFE_INTEGER });
      for (const value of [undefined, minimum - 1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
        expect(() => parse(dir, { ...full, [key]: value })).toThrow();
      }
    }
  }
  for (const hidden of [offline, unresolved, { type: 'device_offline', device_id: device, control_runtime_id: uuid(1) }]) {
    expect(parse('relayToOwner', hidden)).toEqual(hidden);
    for (const [key, value] of Object.entries(discovery)) {
      expect(() => parse('relayToOwner', { ...hidden, [key]: value })).toThrow();
    }
  }
  expect(() => parse('relayToOwner', { ...target, ...discovery })).toThrow();
  const historicalTarget = { ...target, control_version: 1, session_version: 2 };
  expect(parse('relayToOwner', historicalTarget)).toEqual(historicalTarget);
});

test('authentication preserves canonical nonce/sig, sizes and directions', () => {
  const sig = `${'A'.repeat(86)}==`;
  expect(parse('relayToOwner', { type: 'challenge', nonce: device })).toMatchObject({ nonce: device });
  expect(parse('hostToRelay', { type: 'auth', sig })).toMatchObject({ sig });
  for (const [direction, frame] of [
    ['relayToHost', { type: 'challenge', nonce: sig }],
    ['ownerToRelay', { type: 'auth', signature: sig }],
    ['ownerToRelay', { type: 'auth', sig: device }],
    ['relayToHost', { type: 'auth', sig }],
  ] as const) expect(() => parse(direction, frame)).toThrow();
});

test('route directions bind authenticated Owner and hop ticket; ct remains opaque', () => {
  expect(parse('ownerToRelay', route)).toEqual(route);
  for (const extra of [{ source_owner_id: owner }, { target_owner_id: owner }, { delivery_id: 't' }]) {
    expect(() => parse('ownerToRelay', { ...route, ...extra })).toThrow();
  }
  const toHost = { ...route, source_owner_id: owner, delivery_id: 't' };
  expect(parse('relayToHost', toHost)).toEqual(toHost);
  expect(() => parse('relayToHost', { ...route, source_owner_id: owner })).toThrow();
  expect(() => parse('hostToRelay', route)).toThrow();
  const fromHost = { ...route, target_owner_id: owner };
  expect(parse('hostToRelay', fromHost)).toEqual(fromHost);
  expect(() => parse('hostToRelay', { ...fromHost, source_owner_id: owner })).toThrow();
  expect(parse('relayToOwner', { ...fromHost, delivery_id: 't2' })).toMatchObject({ ct: route.ct });
  expect(() => parse('relayToOwner', toHost)).toThrow();
});

test('target, purpose and reserved lane cannot be mixed', () => {
  expect(parse('ownerToRelay', { ...route, target: session, purpose: 'session', traffic_class: 'bulk' })).toMatchObject({ target: session });
  for (const field of [{ target: session }, { purpose: 'session' }, { traffic_class: 'normal' }, { purpose: 'pairing' }, { pair_attempt_id: uuid(5) }, { target: { ...control, endpoint_id: uuid(2) } }]) {
    expect(() => parse('ownerToRelay', { ...route, ...field })).toThrow();
  }
  expect(parse('ownerToRelay', { ...route, purpose: 'pairing', pair_attempt_id: uuid(5) })).toMatchObject({ purpose: 'pairing' });
});

test('only the control domain accepts control requests and no remote filesystem commands', () => {
  expect(decodeControlRequest(encodeControlRequest(start))).toEqual(start);
  for (const extra of [{ path: '/fixture' }, { command: 'fixture' }, { type: 'revoke' }, { control_version: 1 }, { type: 'stop_slot', slot_id: 'not-uuid', runtime_instance_id: uuid(3) }]) {
    expect(() => decodeControlRequest(btoa(JSON.stringify({ ...start, ...extra })))).toThrow();
  }
  expect(() => decodeClientFrameV2(start)).toThrow();
  const pair = { type: 'pair_ok', control_version: CONTROL_VERSION, in_reply_to: 'pair', device_id: device } as const;
  expect(decodePairOk(encodePairOk(pair))).toEqual(pair);
  expect(() => decodePairOk(btoa(JSON.stringify({ ...pair, session_name: 'not a device field' })))).toThrow();
  expect(() => decodeControlRequest(encodePairOk(pair))).toThrow();
});

test('ack is hop admission, not business success; credit has no declared byte count', () => {
  const ack = { type: 'route_ack', route_id: 'r1', outcome: 'accepted' };
  expect(parse('relayToHost', ack)).toEqual(ack);
  expect(() => parse('relayToHost', { ...ack, outcome: 'committed' })).toThrow();
  const ticket = { type: 'route_credit', delivery_id: 't' };
  expect(parse('hostToRelay', ticket)).toEqual(ticket);
  expect(() => parse('hostToRelay', { ...ticket, bytes: 4000 })).toThrow();
});

test('complete encoded up/down envelope sizes include UTF-8, escaping and the delivered ticket', () => {
  const up = { ...route, ct: '', source_owner_id: owner, delivery_id: uuid(9) };
  const down = { ...route, ct: '', target_owner_id: owner, delivery_id: uuid(9) };
  for (const [dir, base, budget] of [['relayToHost', up, LIMITS.controlUpBytes], ['relayToOwner', down, LIMITS.controlDownBytes]] as const) {
    const unit = '测"';
    const remaining = budget - length(JSON.stringify(base));
    const ct = unit.repeat(Math.floor(remaining / 5)) + 'x'.repeat(remaining % 5);
    expect(length(encodeOuter(dir, { ...base, ct }))).toBe(budget);
    expect(() => parse(dir, { ...base, ct: ct + 'x' })).toThrow(/exceeds/);
    expect(() => decodeOuter(dir, `${JSON.stringify({ ...base, ct })} `)).toThrow(/exceeds/);
  }
});

test('a full project and slot page of bounded items fits the encoded 64 KiB route', () => {
  const common = { control_version: CONTROL_VERSION, in_reply_to: 'r'.repeat(96), target_channel_id: 'c'.repeat(96), status: 'ok' } as const;
  const projects = Array.from({ length: MAX_CONTROL_PAGE_ITEMS }, (_, i) => ({ project_id: uuid(i + 20), name: '测'.repeat(32) }));
  const slots = projects.map(({ project_id }, i) => ({ slot_id: uuid(i + 60), session_id: uuid(i + 90), project_id, state: 'unknown' as const }));
  for (const ct of [
    encodeControlResponse({ ...common, type: 'list_projects_result', result: { items: projects, next_cursor: projects.at(-1)!.project_id } }),
    encodeControlResponse({ ...common, type: 'list_slots_result', result: { items: slots, next_cursor: slots.at(-1)!.slot_id } }),
  ]) {
    const reply: HostRoute = { ...route, target_owner_id: owner, ct };
    const nextHop = encodeOuter('relayToOwner', { ...reply, delivery_id: uuid(20) });
    expect(length(nextHop)).toBeLessThan(LIMITS.controlDownBytes);
  }
  expect(() => encodeControlResponse({ ...common, type: 'list_projects_result', result: { items: [...projects, { name: 'extra', project_id: uuid(99) }] } })).toThrow();
});

test('a response settles only the matching device, generation, request and channel', () => {
  const routeBinding = { device_id: device, control_runtime_id: uuid(1), request_id: 'req', channel_id: 'tab-x' };
  const expected = { ...routeBinding };
  const response = { type: 'start_slot_result', status: 'error', control_version: CONTROL_VERSION, in_reply_to: 'req', target_channel_id: 'tab-x', error: { code: 'capacity' } } as const;
  expect(matchesControlResponse(expected, routeBinding, response)).toBe(true);
  expect(matchesControlResponse(expected, { ...routeBinding, device_id: owner }, response)).toBe(false);
  expect(matchesControlResponse(expected, { ...routeBinding, control_runtime_id: uuid(2) }, response)).toBe(false);
  expect(matchesControlResponse(expected, routeBinding, { ...response, target_channel_id: 'tab-y' })).toBe(false);
  expect(matchesControlResponse(expected, routeBinding, { ...response, in_reply_to: 'other' })).toBe(false);
});
