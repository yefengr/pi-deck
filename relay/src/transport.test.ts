import WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TransportPool, type RouteInput, type TransportPeer, type TransportPoolOptions } from "./transport.js";

const OPEN = WebSocket.OPEN;

/** 可控假 socket：不自动回调，测试用 drain 决定缓冲何时释放。 */
class FakeSocket implements TransportPeer {
  readyState: number = OPEN;
  bufferedAmount = 0;
  readonly written: string[] = [];
  terminateCount = 0;
  throwOnSend = false;
  private readonly pending: Array<{ bytes: number; callback: (error?: Error) => void }> = [];

  send(text: string, callback: (error?: Error) => void): void {
    if (this.throwOnSend) throw new Error("send failed");
    const bytes = Buffer.byteLength(text, "utf8");
    this.written.push(text);
    this.bufferedAmount += bytes;
    this.pending.push({ bytes, callback });
  }

  drain(error?: Error): boolean {
    const entry = this.pending.shift();
    if (entry === undefined) return false;
    this.bufferedAmount -= entry.bytes;
    entry.callback(error);
    return true;
  }

  drainAll(): number {
    let drained = 0;
    while (this.drain()) drained += 1;
    return drained;
  }

  get pendingSends(): number {
    return this.pending.length;
  }

  terminate(): void {
    this.terminateCount += 1;
    this.readyState = WebSocket.CLOSED;
  }
}

function encoder(label: string, padding = 0): { ids: string[]; encode: (deliveryId: string) => string } {
  const ids: string[] = [];
  return {
    ids,
    encode: (deliveryId) => {
      ids.push(deliveryId);
      return JSON.stringify({ label, pad: "x".repeat(padding), ticket: deliveryId.slice(0, 4) });
    },
  };
}

function payload(text: string): { label?: string; delivery_id?: string } {
  return JSON.parse(text) as { label?: string; delivery_id?: string };
}

function writtenLabels(socket: FakeSocket): string[] {
  return socket.written.flatMap((text) => {
    const frame = payload(text);
    return typeof frame.label === "string" ? [frame.label] : [];
  });
}

function lastLabel(socket: FakeSocket): string | undefined {
  const last = socket.written.at(-1);
  return last === undefined ? undefined : payload(last).label;
}

type AcceptOptions = { source?: TransportPeer; ownerId?: string; padding?: number };

function accept(pool: TransportPool, socket: TransportPeer, input: RouteInput, label: string, options: AcceptOptions = {}): string {
  const frames = encoder(label, options.padding);
  expect(pool.route(socket, input, frames.encode, options.source, options.ownerId)).toBe("accepted");
  const deliveryId = frames.ids.at(-1);
  if (deliveryId === undefined) throw new Error("encode 未被调用");
  return deliveryId;
}

const control: RouteInput = { deviceId: "device-1", lane: "control" };
const bulkOf = (endpointId: string): RouteInput => ({ deviceId: "device-1", lane: "bulk", endpointId });
const normalOf = (endpointId: string): RouteInput => ({ deviceId: "device-1", lane: "normal", endpointId });

function createPool(options: TransportPoolOptions = {}): TransportPool {
  return new TransportPool({ creditTimeoutMs: 0, ...options });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("调度与公平", () => {
  it("同一 lane 的两个 endpoint 轮转，单个会话不能独占", () => {
    const pool = createPool({ maxBufferedBytes: 100, maxTotalBufferedBytes: 10_000 });
    const socket = new FakeSocket();
    pool.add(socket, () => undefined);
    for (let index = 0; index < 8; index += 1) accept(pool, socket, bulkOf("endpoint-a"), `A${index}`);
    for (let index = 0; index < 8; index += 1) accept(pool, socket, bulkOf("endpoint-b"), `B${index}`);
    // 路由额度（100 减系统保留 25）只够一帧，其余留在队列里按轮转写出
    expect(writtenLabels(socket)).toEqual(["A0"]);

    const labels: Array<string | undefined> = [];
    for (let index = 0; index < 15; index += 1) {
      expect(socket.drain()).toBe(true);
      labels.push(lastLabel(socket));
    }
    expect(labels).toEqual([
      "A1", "B0", "A2", "B1", "A3", "B2", "A4", "B3", "A5", "B4", "A6", "B5", "A7", "B6", "B7",
    ]);
    expect(pool.ticketCount).toBe(16);
    pool.close();
  });

  it("normal 持续排队时 bulk 仍按调度轮前进", () => {
    const pool = createPool({ maxBufferedBytes: 100, maxTotalBufferedBytes: 10_000 });
    const socket = new FakeSocket();
    pool.add(socket, () => undefined);
    for (let index = 0; index < 10; index += 1) accept(pool, socket, normalOf("session-1"), `N${index}`);
    for (let index = 0; index < 6; index += 1) accept(pool, socket, bulkOf("session-1"), `B${index}`);
    expect(writtenLabels(socket)).toEqual(["N0"]);

    const labels: string[] = [];
    for (let index = 0; index < 15; index += 1) {
      socket.drain();
      const label = lastLabel(socket);
      if (label !== undefined) labels.push(label);
    }
    expect(labels).toHaveLength(15);
    const bulkPositions = labels.flatMap((label, index) => (label.startsWith("B") ? [index] : []));
    expect(bulkPositions.length).toBeGreaterThanOrEqual(5);
    for (let index = 1; index < bulkPositions.length; index += 1) {
      expect(bulkPositions[index]! - bulkPositions[index - 1]!).toBeLessThanOrEqual(3);
    }
    pool.close();
  });

  it("全局 WS 预算释放后唤醒被挡住的其他连接", () => {
    const pool = createPool({ maxBufferedBytes: 200, maxTotalBufferedBytes: 100 });
    const first = new FakeSocket();
    const second = new FakeSocket();
    pool.add(first, () => undefined);
    pool.add(second, () => undefined);
    accept(pool, first, control, "first", { padding: 30 });
    accept(pool, second, control, "second", { padding: 30 });
    expect(first.pendingSends).toBe(1);
    expect(second.pendingSends).toBe(0);
    expect(pool.queuedFrames(second)).toBe(1);

    expect(first.drain()).toBe(true);
    expect(second.pendingSends).toBe(1);
    expect(pool.queuedFrames(second)).toBe(0);
    pool.close();
  });

  it("路由只用到 WS 缓冲的路由额度，系统帧可用保留量", () => {
    const pool = createPool({ maxBufferedBytes: 100, maxTotalBufferedBytes: 10_000 });
    const socket = new FakeSocket();
    pool.add(socket, () => undefined);
    accept(pool, socket, normalOf("session-1"), "first", { padding: 14 });
    accept(pool, socket, normalOf("session-1"), "second", { padding: 14 });
    expect(socket.pendingSends).toBe(1);
    expect(pool.queuedFrames(socket)).toBe(1);
    expect(pool.bufferedBytes).toBeLessThanOrEqual(75);

    expect(pool.send(socket, JSON.stringify({ type: "route_ack" }))).toBe(true);
    expect(pool.bufferedBytes).toBeGreaterThan(60);
    expect(pool.send(socket, "x".repeat(50))).toBe(false);

    socket.drainAll();
    expect(pool.bufferedBytes).toBe(0);
    expect(pool.queuedFrames(socket)).toBe(0);
    expect(writtenLabels(socket)).toEqual(["first", "second"]);
    pool.close();
  });
});

describe("票据", () => {
  it("只接受接收连接自己的、尚未归还的票据", () => {
    const pool = createPool();
    const first = new FakeSocket();
    const second = new FakeSocket();
    const firstClosed: number[] = [];
    pool.add(first, () => firstClosed.push(1));
    pool.add(second, () => undefined);
    const firstId = accept(pool, first, control, "first");
    const secondId = accept(pool, second, control, "second");

    expect(pool.credit(second, firstId)).toBe(false);
    expect(pool.lanePending(first, "control").frames).toBe(1);
    expect(pool.credit(first, "d-unknown")).toBe(false);
    expect(pool.credit(new FakeSocket(), secondId)).toBe(false);

    expect(pool.credit(first, firstId)).toBe(true);
    expect(pool.lanePending(first, "control")).toEqual({ bytes: 0, frames: 0 });
    expect(pool.credit(first, firstId)).toBe(false);

    pool.remove(first);
    expect(pool.credit(first, firstId)).toBe(false);
    expect(firstClosed).toEqual([]);
    expect(pool.credit(second, secondId)).toBe(true);
    pool.close();
  });

  it("尚未写出的票据不接受 credit；真实写出后仅归还一次", () => {
    const pool = createPool({ maxBufferedBytes: 100, maxTotalBufferedBytes: 10_000 });
    const socket = new FakeSocket();
    pool.add(socket, () => undefined);
    accept(pool, socket, control, "written", { padding: 8 });
    const queued = accept(pool, socket, control, "queued", { padding: 8 });
    expect(pool.queuedFrames(socket)).toBe(1);

    expect(pool.credit(socket, queued)).toBe(false);
    socket.drainAll();
    expect(writtenLabels(socket)).toEqual(["written", "queued"]);
    expect(pool.queuedFrames(socket)).toBe(0);
    expect(pool.credit(socket, queued)).toBe(true);
    pool.close();
  });

  it("encode 抛错时直接上抛且不做任何记账", () => {
    const pool = createPool();
    const socket = new FakeSocket();
    pool.add(socket, () => undefined);
    const failure = new Error("outer frame invalid");
    expect(() =>
      pool.route(socket, control, () => {
        throw failure;
      }),
    ).toThrow(failure);
    expect(pool.ticketCount).toBe(0);
    expect(pool.queuedFrames(socket)).toBe(0);
    expect(pool.lanePending(socket, "control")).toEqual({ bytes: 0, frames: 0 });
    pool.close();
  });

  it("credit 超时只断开停止归还的那条连接", () => {
    vi.useFakeTimers();
    const pool = new TransportPool({ creditTimeoutMs: 1000 });
    const slow = new FakeSocket();
    const healthy = new FakeSocket();
    let slowClosed = 0;
    let healthyClosed = 0;
    pool.add(slow, () => {
      slowClosed += 1;
    });
    pool.add(healthy, () => {
      healthyClosed += 1;
    });
    const slowId = accept(pool, slow, control, "slow");
    vi.advanceTimersByTime(500);
    const healthyId = accept(pool, healthy, control, "healthy");
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(600);
    expect(slowClosed).toBe(1);
    expect(slow.terminateCount).toBe(1);
    expect(healthyClosed).toBe(0);
    expect(healthy.terminateCount).toBe(0);
    expect(pool.credit(slow, slowId)).toBe(false);
    expect(pool.lanePending(slow, "control")).toEqual({ bytes: 0, frames: 0 });

    expect(pool.credit(healthy, healthyId)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(5_000);
    expect(healthyClosed).toBe(0);
    expect(healthy.terminateCount).toBe(0);
    pool.close();
  });

  it("remove 清掉定时资源，close 释放全部票据与队列", () => {
    vi.useFakeTimers();
    const pool = new TransportPool({ creditTimeoutMs: 1000 });
    const socket = new FakeSocket();
    let closed = 0;
    pool.add(socket, () => {
      closed += 1;
    });
    accept(pool, socket, control, "pending");
    expect(vi.getTimerCount()).toBe(1);
    pool.remove(socket);
    expect(vi.getTimerCount()).toBe(0);
    expect(pool.ticketCount).toBe(0);
    expect(socket.terminateCount).toBe(0);
    expect(closed).toBe(0);

    const survivor = new FakeSocket();
    pool.add(survivor, () => undefined);
    accept(pool, survivor, control, "survivor");
    expect(vi.getTimerCount()).toBe(1);
    pool.close();
    expect(vi.getTimerCount()).toBe(0);
    expect(pool.ticketCount).toBe(0);
    expect(pool.lanePending(survivor, "control")).toEqual({ bytes: 0, frames: 0 });
    expect(pool.credit(survivor, "d-unknown")).toBe(false);
    expect(pool.route(survivor, control, encoder("late").encode)).toBe("closed");
    expect(pool.send(survivor, "ping")).toBe(false);
    expect(closed).toBe(0);
  });
});

describe("预算", () => {
  it("窗口耗尽返回 busy，lane 与 endpoint 相互独立", () => {
    const pool = createPool();
    const socket = new FakeSocket();
    pool.add(socket, () => undefined);
    for (let index = 0; index < 64; index += 1) accept(pool, socket, control, `c${index}`);
    expect(pool.route(socket, control, encoder("overflow").encode)).toBe("busy");

    expect(pool.route(socket, { deviceId: "device-1", lane: "pairing" }, encoder("pair").encode)).toBe("accepted");
    for (let index = 0; index < 32; index += 1) accept(pool, socket, bulkOf("session-1"), `b${index}`);
    expect(pool.route(socket, bulkOf("session-1"), encoder("blocked").encode)).toBe("busy");
    expect(pool.route(socket, bulkOf("session-2"), encoder("other").encode)).toBe("accepted");

    const oversized = "x".repeat(512 * 1024 + 1);
    expect(pool.route(socket, { deviceId: "device-1", lane: "pairing" }, () => oversized)).toBe("busy");
    pool.close();
  });

  it("多条连接各自的窗口独立，互不影响", () => {
    const pool = createPool();
    const first = new FakeSocket();
    const second = new FakeSocket();
    pool.add(first, () => undefined);
    pool.add(second, () => undefined);
    for (let index = 0; index < 64; index += 1) accept(pool, first, control, `f${index}`);
    expect(pool.route(first, control, encoder("blocked").encode)).toBe("busy");
    expect(accept(pool, second, control, "second")).toBeDefined();
    expect(pool.lanePending(second, "control").frames).toBe(1);
    pool.close();
  });
});

describe("断开、撤销与接管", () => {
  it("hasOutstanding 只报告该接收流的未还票据", () => {
    const pool = createPool({ maxBufferedBytes: 100, maxTotalBufferedBytes: 10_000 });
    const first = new FakeSocket();
    const second = new FakeSocket();
    pool.add(first, () => undefined);
    pool.add(second, () => undefined);
    const firstId = accept(pool, first, normalOf("endpoint-1"), "first", { ownerId: "owner-1" });
    const secondId = accept(pool, second, normalOf("endpoint-1"), "second", { ownerId: "owner-1" });

    expect(pool.hasOutstanding(first, "device-1", "normal", "endpoint-1")).toBe(true);
    expect(pool.hasOutstanding(first, "device-1", "normal")).toBe(true);
    expect(pool.hasOutstanding(first, "device-1", "normal", "endpoint-2")).toBe(false);
    expect(pool.hasOutstanding(first, "device-2", "normal", "endpoint-1")).toBe(false);
    expect(pool.hasOutstanding(first, "device-1", "bulk", "endpoint-1")).toBe(false);

    pool.disconnect(first);
    expect(first.terminateCount).toBe(1);
    expect(second.terminateCount).toBe(0);
    expect(pool.hasOutstanding(first, "device-1", "normal", "endpoint-1")).toBe(false);
    expect(pool.hasOutstanding(second, "device-1", "normal", "endpoint-1")).toBe(true);
    expect(pool.credit(first, firstId)).toBe(false);

    expect(pool.credit(second, secondId)).toBe(true);
    expect(pool.hasOutstanding(second, "device-1", "normal", "endpoint-1")).toBe(false);
    expect(accept(pool, second, normalOf("endpoint-1"), "third")).toBeDefined();
    pool.close();
  });

  it("disconnect 幂等，remove 不回调 onClose", () => {
    const pool = createPool();
    const socket = new FakeSocket();
    let closed = 0;
    pool.add(socket, () => {
      closed += 1;
    });
    pool.disconnect(socket);
    expect(closed).toBe(1);
    expect(socket.terminateCount).toBe(1);
    pool.disconnect(socket);
    pool.remove(socket);
    expect(closed).toBe(1);
    expect(socket.terminateCount).toBe(1);
    expect(pool.route(socket, control, encoder("late").encode)).toBe("closed");

    const closing = new FakeSocket();
    closing.readyState = WebSocket.CLOSING;
    pool.add(closing, () => undefined);
    expect(pool.route(closing, control, encoder("closing").encode)).toBe("closed");
    expect(pool.send(closing, "ping")).toBe(false);
    pool.close();
  });

  it("revoke 清掉该设备对该 Owner 的出入队列与票据", () => {
    const pool = createPool({ maxBufferedBytes: 100, maxTotalBufferedBytes: 10_000 });
    const owner = new FakeSocket();
    const host = new FakeSocket();
    pool.add(owner, () => undefined);
    pool.add(host, () => undefined);
    const toHost = accept(pool, host, control, "to-host", { source: owner, ownerId: "owner-1" });
    const toOwner = accept(pool, owner, control, "to-owner", { source: host, ownerId: "owner-1" });
    const otherOwner = accept(pool, host, control, "other-owner", { source: owner, ownerId: "owner-2" });
    expect(pool.queuedFrames(host)).toBe(1);
    expect(pool.lanePending(host, "control").frames).toBe(2);

    pool.revoke("device-1", "owner-1");
    expect(pool.lanePending(host, "control").frames).toBe(1);
    expect(pool.lanePending(owner, "control")).toEqual({ bytes: 0, frames: 0 });
    expect(pool.queuedFrames(host)).toBe(1);
    expect(pool.credit(host, toHost)).toBe(false);
    expect(pool.credit(owner, toOwner)).toBe(false);

    expect(pool.credit(host, otherOwner)).toBe(false);
    host.drainAll();
    expect(pool.queuedFrames(host)).toBe(0);
    expect(writtenLabels(host)).toEqual(["to-host", "other-owner"]);
    expect(pool.credit(host, otherOwner)).toBe(true);
    pool.close();
  });

  it("remove 发起连接也作废旧票据，迟到 credit 不增额度",  () => {
    const pool = createPool();
    const owner = new FakeSocket();
    const host = new FakeSocket();
    pool.add(owner, () => undefined);
    pool.add(host, () => undefined);
    const deliveryId = accept(pool, host, control, "forwarded", { source: owner, ownerId: "owner-1" });

    pool.remove(owner);
    expect(pool.lanePending(host, "control").frames).toBe(0);
    expect(pool.hasOutstanding(host, "device-1", "control")).toBe(false);
    expect(pool.credit(host, deliveryId)).toBe(false);
    expect(pool.ticketCount).toBe(0);
    pool.close();
  });

  it("写出失败按断开处理，且 onClose 只回调一次", () => {
    const pool = createPool();
    const socket = new FakeSocket();
    socket.throwOnSend = true;
    let closed = 0;
    pool.add(socket, () => {
      closed += 1;
    });
    const frames = encoder("boom");
    expect(pool.route(socket, control, frames.encode)).toBe("accepted");
    expect(closed).toBe(1);
    expect(socket.terminateCount).toBe(1);
    expect(pool.ticketCount).toBe(0);
    expect(pool.credit(socket, frames.ids.at(-1)!)).toBe(false);
    pool.disconnect(socket);
    expect(closed).toBe(1);
    expect(socket.terminateCount).toBe(1);

    const system = new FakeSocket();
    system.throwOnSend = true;
    let systemClosed = 0;
    pool.add(system, () => {
      systemClosed += 1;
    });
    expect(pool.send(system, "ping")).toBe(false);
    expect(systemClosed).toBe(1);
    expect(system.terminateCount).toBe(1);
    pool.close();
  });
});
