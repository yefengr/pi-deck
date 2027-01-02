import { expect, test } from "vitest";
import {
  decodeFileFrame, decodeFileRoute, encodeFileFrame, encodeFileRoute, uploadHeaderSchema,
  DIRECTIONS, FILE_BLOCK_BYTES, FILE_BUSINESS_HEADER_BYTES, FILE_FRAME_BYTES, FILE_PREFIX_BYTES, JsonScanner,
  FILE_ROUTE_HEADER_BYTES, FILE_TRANSFER_MAX_BYTES,
  type FileFrame, type FileRoute,
} from "./index.js";

const device = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";
const owner = "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=";
const uuid = (seq: number) => `10000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
const returnId = uuid(4);
const empty = new Uint8Array();
const block = new Uint8Array([0, 127, 128, 255]);
const utf8 = new TextEncoder();
const text = (value: unknown) => utf8.encode(JSON.stringify(value));
const plainRoute = { type: "route", route_id: "r:1", device_id: device, traffic_class: "bulk" } as const;
const uploadRoute = { ...plainRoute, op: "upload", purpose: "session", target: {
  kind: "session", endpoint_id: uuid(1), runtime_instance_id: uuid(2),
} } as const satisfies FileRoute<"ownerToRelay">;
const readRoute = { ...plainRoute, op: "read", purpose: "control", target: {
  kind: "control", control_runtime_id: uuid(3),
} } as const satisfies FileRoute<"ownerToRelay">;
const toHost = { source_owner_id: owner, delivery_id: "hop:1" } as const;
const replyRoute = { ...readRoute, target_owner_id: owner };
const upload = { type: "upload", protocol_version: 3, id: "req", channel_id: "频道😀", session_id: "session",
  upload_scope: "scope", upload_id: "upload", offset: 12, length: block.byteLength } as const;
const read = { type: "read", protocol_version: 3, id: "req", channel_id: "tab", slot_id: uuid(1),
  session_id: "session", transfer_id: "transfer", offset: 12, length: block.byteLength } as const;
const reply = { protocol_version: 3, in_reply_to: read.id, target_channel_id: read.channel_id,
  slot_id: read.slot_id, session_id: read.session_id, transfer_id: read.transfer_id, offset: read.offset } as const;
const data = { ...reply, type: "data", length: read.length, sha256: "ab".repeat(32) } as const;
const readError = { ...reply, type: "read_error", code: "busy" } as const;

// 不经过生产编码器，以独立布局和原始字节构造合法与畸形输入。
function wire(route: Uint8Array, header: Uint8Array, bytes = empty): Uint8Array {
  const frame = new Uint8Array(9 + route.length + header.length + bytes.length);
  frame.set([0x41, 0x49, 0x52, 0x46, 5, route.length >>> 8, route.length & 0xff, header.length >>> 8, header.length & 0xff]);
  frame.set(route, 9);
  frame.set(header, 9 + route.length);
  frame.set(bytes, 9 + route.length + header.length);
  return frame;
}

const cases = [
  ["ownerToRelay", { route: uploadRoute, header: upload, bytes: block }],
  ["ownerToRelay", { route: readRoute, header: read, bytes: empty }],
  ["relayToHost", { route: { ...uploadRoute, ...toHost }, header: upload, bytes: block }],
  ["relayToHost", { route: { ...readRoute, ...toHost, return_id: returnId }, header: read, bytes: empty }],
  ["hostToRelay", { route: { ...replyRoute, op: "data", return_id: returnId }, header: data, bytes: block }],
  ["hostToRelay", { route: { ...replyRoute, op: "read_error", return_id: returnId }, header: readError, bytes: empty }],
  ["relayToOwner", { route: { ...replyRoute, op: "data", delivery_id: "hop:2" }, header: data, bytes: block }],
  ["relayToOwner", { route: { ...replyRoute, op: "read_error", delivery_id: "hop:2" }, header: readError, bytes: empty }],
] as const;

test.each(cases.map(([direction, frame]) => ({ direction, frame, op: frame.route.op })))(
  "$direction $op round trips with AIRF/5 and rejects other directions", ({ direction, frame }) => {
    const independent = wire(text(frame.route), text(frame.header), frame.bytes);
    expect(decodeFileFrame(direction, independent)).toEqual(frame);
    const encoded = encodeFileFrame(direction, frame);
    const routed = decodeFileRoute(direction, encoded);
    expect(decodeFileFrame(direction, encoded)).toEqual(frame);
    expect(encoded).toEqual(wire(text(routed.route), routed.header, frame.bytes));
    expect(new DataView(encoded.buffer).getUint16(7)).toBe(routed.header.byteLength);
    for (const other of DIRECTIONS) {
      if (other !== direction) expect(() => decodeFileRoute(other, encoded)).toThrow();
    }
  },
);

test("Relay rewraps read/reply without parsing or changing opaque business bytes", () => {
  const header = utf8.encode(`\n${JSON.stringify(read)} \t`);
  const input = wire(text(readRoute), header);
  const pooled = new Uint8Array(input.length + 31).fill(0xaa);
  pooled.set(input, 13);
  const inbound = decodeFileRoute("ownerToRelay", pooled.subarray(13, 13 + input.length));
  expect(inbound.header.buffer).toBe(pooled.buffer);
  expect(inbound.header.byteOffset).toBe(13 + 9 + text(readRoute).length);
  expect(inbound.bytes.buffer).toBe(pooled.buffer);
  const forwarded = encodeFileRoute("relayToHost", { ...inbound, route: { ...inbound.route, ...readRoute, ...toHost, return_id: returnId } });
  expect(decodeFileRoute("relayToHost", forwarded).header).toEqual(header);
  expect(decodeFileFrame("relayToHost", forwarded).header).toEqual(read);

  const hostRoute = { ...replyRoute, op: "data", return_id: returnId } as const;
  const opaque = Uint8Array.of(0xff, 0xfe, 0x7b);
  const fromHost = decodeFileRoute("hostToRelay", wire(text(hostRoute), opaque, block));
  const { return_id, ...route } = fromHost.route;
  expect(return_id).toBe(returnId);
  const toOwner = encodeFileRoute("relayToOwner", { ...fromHost, route: { ...route, delivery_id: "hop:2" } });
  const delivered = decodeFileRoute("relayToOwner", toOwner);
  expect(delivered.route).not.toHaveProperty("return_id");
  expect(delivered.header).toEqual(opaque);
  expect(delivered.bytes).toEqual(block);
  expect(delivered.bytes.buffer).toBe(toOwner.buffer);
  expect(() => decodeFileFrame("relayToOwner", toOwner)).toThrow();
});

test("route fields bind operation/domain, bulk lane, canonical identities and return IDs per hop", () => {
  for (const extra of [
    { op: "data" }, { op: "file_read" }, { type: "auth" }, { purpose: "pairing" }, { purpose: "session" },
    { traffic_class: "control" }, { target: uploadRoute.target }, { target: { ...readRoute.target, endpoint_id: uuid(3) } },
    { device_id: owner.replace("I=", "J=") }, { route_id: "bad route" }, { route_id: "r".repeat(97) },
    { ct: "text" }, { pair_attempt_id: uuid(9) }, { source_owner_id: owner }, { target_owner_id: owner },
    { delivery_id: "d" }, { return_id: returnId },
  ]) {
    const route = { ...readRoute, ...extra };
    expect(() => decodeFileRoute("ownerToRelay", wire(text(route), text(read)))).toThrow();
    expect(() => encodeFileRoute("ownerToRelay", { route: route as FileRoute<"ownerToRelay">, header: text(read), bytes: empty })).toThrow();
  }
  const acceptedRead = { ...readRoute, ...toHost, return_id: returnId };
  for (const bad of [
    { ...readRoute, ...toHost }, { ...acceptedRead, return_id: "not-a-uuid" }, { ...acceptedRead, delivery_id: "" },
    { ...acceptedRead, source_owner_id: "invalid" }, { ...acceptedRead, target_owner_id: owner },
    { ...uploadRoute, ...toHost, return_id: returnId },
  ]) expect(() => decodeFileRoute("relayToHost", wire(text(bad), text(read)))).toThrow();
  const readErrorRoute = { ...replyRoute, op: "read_error" } as const;
  for (const [direction, bad] of [
    ["hostToRelay", readErrorRoute], ["hostToRelay", { ...readErrorRoute, return_id: returnId, delivery_id: "d" }],
    ["hostToRelay", { ...readErrorRoute, return_id: returnId, target_owner_id: null }],
    ["relayToOwner", readErrorRoute], ["relayToOwner", { ...readErrorRoute, delivery_id: "d", return_id: returnId }],
  ] as const) expect(() => decodeFileRoute(direction, wire(text(bad), text(readError)))).toThrow();
});

test("each length is bounded independently; maximum complete frame and file range are inclusive", () => {
  expect(FILE_BLOCK_BYTES).toBe(256 * 1024);
  expect(FILE_TRANSFER_MAX_BYTES).toBe(200 * 1024 * 1024);
  expect(FILE_ROUTE_HEADER_BYTES).toBe(2048);
  expect(FILE_BUSINESS_HEADER_BYTES).toBe(4096);
  expect(FILE_PREFIX_BYTES).toBe(9);
  const pad = (value: unknown, length: number) => {
    const encoded = text(value);
    const padded = new Uint8Array(length).fill(0x20);
    padded.set(encoded);
    return padded;
  };
  const bigBlock = new Uint8Array(FILE_BLOCK_BYTES);
  const last = { ...upload, offset: FILE_TRANSFER_MAX_BYTES - bigBlock.length, length: bigBlock.length };
  const max = wire(pad(uploadRoute, 2048), pad(last, 4096), bigBlock);
  expect(max.length).toBe(FILE_FRAME_BYTES);
  expect(decodeFileFrame("ownerToRelay", max).header).toEqual(last);
  expect(decodeFileFrame("ownerToRelay", encodeFileFrame("ownerToRelay", { route: uploadRoute, header: last, bytes: bigBlock })).header).toEqual(last);
  for (const oversized of [
    wire(pad(uploadRoute, 2049), text(upload), block),
    wire(text(uploadRoute), pad(upload, 4097), block),
    wire(text(uploadRoute), text(upload), new Uint8Array(FILE_BLOCK_BYTES + 1)),
    new Uint8Array(FILE_FRAME_BYTES + 1),
  ]) expect(() => decodeFileRoute("ownerToRelay", oversized)).toThrow();
  expect(() => encodeFileRoute("ownerToRelay", { route: uploadRoute, header: pad(last, 4097), bytes: block })).toThrow();
  expect(() => encodeFileFrame("ownerToRelay", { route: uploadRoute, header: { ...last, offset: last.offset + 1 }, bytes: bigBlock })).toThrow();
});

test("truncated prefixes/headers, bad magic and old version fail at the Relay", () => {
  const valid = wire(text(uploadRoute), text(upload), block);
  for (const cutoff of [0, 4, 8, 9, valid.length - block.length - 1, valid.length - block.length]) {
    expect(() => decodeFileRoute("ownerToRelay", valid.subarray(0, cutoff))).toThrow();
  }
  for (const [index, bytes] of [ [0, [0xaa]], [4, [4]], [5, [0, 0]], [5, [255, 255]], [7, [0, 0]], [7, [255, 255]] ] as const) {
    const malformed = valid.slice();
    malformed.set(bytes, index);
    expect(() => decodeFileRoute("ownerToRelay", malformed)).toThrow();
  }
});

test("JSON rejects BOM, bad UTF-8, duplicate or unknown keys and lone surrogates", () => {
  const routeText = JSON.stringify(uploadRoute);
  const headerText = JSON.stringify(upload);
  const invalidRoutes = [
    utf8.encode(`\ufeff${routeText}`), Uint8Array.of(0xc0, 0xaf),
    utf8.encode(routeText.replace('"op":"upload"', '"op":"upload","\\u006fp":"upload"')),
    utf8.encode(routeText.replace('"kind":"session"', '"kind":"session","kind":"session"')),
    utf8.encode(`{"__proto__":null,${routeText.slice(1)}`),
    utf8.encode(`${routeText}{}`),
  ];
  for (const route of invalidRoutes) expect(() => decodeFileRoute("ownerToRelay", wire(route, text(upload), block))).toThrow();
  const invalidHeaders = [
    utf8.encode(`\ufeff${headerText}`), Uint8Array.of(0xed, 0xa0, 0x80),
    utf8.encode(headerText.replace('"length":4', '"length":4,"l\\u0065ngth":4')),
    utf8.encode(headerText.replace('"req"', '"\\ud800"')),
    utf8.encode(`{"__proto__":null,${headerText.slice(1)}`), new Uint8Array([0x5b, 0x5d]),
  ];
  for (const header of invalidHeaders) {
    const raw = wire(text(uploadRoute), header, block);
    expect(decodeFileRoute("ownerToRelay", raw).header).toEqual(header);
    expect(() => decodeFileFrame("ownerToRelay", raw)).toThrow();
  }
});

test("shared scanner keeps generic JSON numbers for legacy text and passes exact lexemes to AIRF", () => {
  const input = '{"values":[-0,1.00000000000000001,1e999,9007199254740993]}';
  expect(() => new JsonScanner(input).scan()).not.toThrow();
  const tokens: string[] = [];
  new JsonScanner(input, (source) => { tokens.push(source); }).scan();
  expect(tokens).toEqual(["-0", "1.00000000000000001", "1e999", "9007199254740993"]);
});

test.each(["-0", "01", "1.0", "1.00000000000000001", "1e0", "1E+1", "1e-999", "9007199254740992", "1e999"])(
  "rejects noncanonical JSON number %s before normalization",
  (number) => {
    const header = utf8.encode(JSON.stringify(upload).replace('"offset":12', `"offset":${number}`));
    expect(() => decodeFileFrame("ownerToRelay", wire(text(uploadRoute), header, block))).toThrow();
  },
);

test("only data and upload carry bytes, and endpoints check declared length and operation", () => {
  const broken = [
    { route: uploadRoute, header: upload, bytes: block.subarray(0, 3) },
    { route: uploadRoute, header: upload, bytes: Uint8Array.of(...block, 1) },
    { route: uploadRoute, header: upload, bytes: empty },
    { route: readRoute, header: read, bytes: block },
    { route: readRoute, header: { ...read, type: "upload" }, bytes: empty },
    { route: readRoute, header: { ...read, length: 0 }, bytes: empty },
    { route: readRoute, header: { ...read, length: FILE_BLOCK_BYTES + 1 }, bytes: empty },
    { route: readRoute, header: { ...read, offset: FILE_TRANSFER_MAX_BYTES - 1 }, bytes: empty },
    { route: readRoute, header: { ...read, slot_id: "not-a-uuid" }, bytes: empty },
    { route: readRoute, header: { ...read, transfer_id: "" }, bytes: empty },
  ];
  for (const frame of broken) {
    expect(() => decodeFileFrame("ownerToRelay", wire(text(frame.route), text(frame.header), frame.bytes))).toThrow();
    expect(() => encodeFileFrame("ownerToRelay", frame as FileFrame<"ownerToRelay">)).toThrow();
  }
  expect(() => decodeFileRoute("ownerToRelay", wire(text(readRoute), text(read), block))).toThrow();
  expect(() => decodeFileRoute("ownerToRelay", wire(text(uploadRoute), text(upload)))).toThrow();

  const hostDataRoute = { ...replyRoute, op: "data", return_id: returnId } as const;
  const hostErrorRoute = { ...hostDataRoute, op: "read_error" } as const;
  for (const invalid of [
    { ...data, sha256: "A".repeat(64) }, { ...data, sha256: "a".repeat(63) }, { ...data, length: 3 },
    { ...data, length: 0 }, { ...data, in_reply_to: "" }, { ...data, channel_id: "tab" },
  ]) expect(() => decodeFileFrame("hostToRelay", wire(text(hostDataRoute), text(invalid), block))).toThrow();
  for (const invalid of [
    { ...readError, code: "custom failure" }, { ...readError, retryable: true }, { ...readError, length: 0 },
    { ...readError, offset: FILE_TRANSFER_MAX_BYTES }, { ...readError, transfer_id: null },
  ]) expect(() => decodeFileFrame("hostToRelay", wire(text(hostErrorRoute), text(invalid)))).toThrow();
  expect(() => decodeFileRoute("hostToRelay", wire(text(hostErrorRoute), text(readError), block))).toThrow();
  expect(() => decodeFileRoute("hostToRelay", wire(text(hostDataRoute), text(data)))).toThrow();
});

test("upload IPC can reuse strict header validation without wrapping a frame", () => {
  expect(uploadHeaderSchema.parse(upload)).toEqual(upload);
  const ids = Object.fromEntries(["id", "channel_id", "session_id", "upload_scope", "upload_id"].map(
    (key) => [key, "\x00".repeat(256)],
  ));
  for (const overrides of [
    { type: "attachment_chunk" }, { protocol_version: 2 }, { upload_scope: undefined }, { session_id: "s".repeat(257) },
    { channel_id: "\ud800" }, { offset: -0 }, { offset: -1 }, { offset: Number.MAX_SAFE_INTEGER },
    { offset: FILE_TRANSFER_MAX_BYTES - 1 }, { length: block.length + 0.5 }, { length: "4" },
    { data_base64: "AAAA" }, { length: 0 }, ids,
  ]) expect(() => uploadHeaderSchema.parse({ ...upload, ...overrides })).toThrow();
});
