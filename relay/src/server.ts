import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";

import WebSocket, { WebSocketServer, type RawData } from "ws";

import { createChallenge, verifyAuth } from "./auth.js";
import { DEFAULT_RELAY_PORT, resolveRelayLimits, type RelayLimits } from "./config.js";
import { decodeFileRoute, encodeOuter, type Hello } from '@pi-air/protocol/outer';
import { PeerRegistry, type Peer } from './registry.js';
import { TransportPool } from './transport.js';
import { helloDirection, parseInbound } from './wire.js';

/** WebSocket 关闭码（RFC 6455）：服务端停机为 1001，违反协议或超出限额为 1008。 */
const CLOSE_GOING_AWAY = 1001;
const CLOSE_POLICY_VIOLATION = 1008;

export type RelayLogEvent = {
  event: "connection_rejected" | "connection_closed" | "authenticated" | "frame_dropped" | "route_dropped" | "pairing_result" | "transport_overflow";
  role?: "host" | "owner";
  outcome?: string;
};
export type StartRelayOptions = {
  host?: string;
  port?: number;
  relayBuild?: number;
  limits?: Partial<RelayLimits>;
  logger?: (event: RelayLogEvent) => void;
};
export type RelayHandle = { port: number; close(): Promise<void> };

type BudgetReservation = { pending: boolean; released: boolean };

export async function startRelay(options: StartRelayOptions = {}): Promise<RelayHandle> {
  const host = options.host ?? "127.0.0.1";
  const port = validatePort(options.port ?? DEFAULT_RELAY_PORT);
  const relayBuild = options.relayBuild ?? 0;
  if (!Number.isSafeInteger(relayBuild) || relayBuild < 0) throw new Error('invalid relay build');
  const limits = resolveRelayLimits(options.limits);
  const logger = safeLogger(options.logger);
  const transports = new TransportPool(limits);
  const registry = new PeerRegistry(transports, limits.maxDeviceRecords, relayBuild);
  const budget = new ConnectionBudget(limits.maxConnections, limits.maxPendingAuth);
  const sessions = new Set<PeerSession>();
  const httpSockets = new Set<Socket>();
  const httpDeadlines = new Map<Duplex, NodeJS.Timeout>();
  const maxHttpSockets = limits.maxConnections + limits.maxPendingAuth;
  let closing = false;
  const clearHttpDeadline = (socket: Duplex) => {
    const deadline = httpDeadlines.get(socket);
    if (deadline !== undefined) clearTimeout(deadline);
    httpDeadlines.delete(socket);
  };

  const server = createServer(
    { connectionsCheckingInterval: Math.min(limits.helloTimeoutMs, 1_000) },
    (request, response) => {
      clearHttpDeadline(request.socket);
      handleHttp(request, response);
    },
  );
  server.headersTimeout = limits.helloTimeoutMs;
  server.requestTimeout = Math.max(limits.helloTimeoutMs, limits.authTimeoutMs);
  server.keepAliveTimeout = limits.helloTimeoutMs;
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: limits.maxFrameBytes });

  server.on("connection", (socket) => {
    if (closing || httpSockets.size >= maxHttpSockets) {
      socket.destroy();
      return;
    }
    httpSockets.add(socket);
    const deadline = setTimeout(() => socket.destroy(), limits.helloTimeoutMs);
    deadline.unref();
    httpDeadlines.set(socket, deadline);
    socket.on("close", () => {
      clearHttpDeadline(socket);
      httpSockets.delete(socket);
    });
  });
  server.on("upgrade", (request, socket, head) => {
    clearHttpDeadline(socket);
    if (closing || pathname(request.url) !== "/") {
      rejectUpgrade(socket, closing ? 503 : 404);
      return;
    }
    const reservation = budget.reserve();
    if (reservation === undefined) {
      logger({ event: "connection_rejected", outcome: "capacity" });
      rejectUpgrade(socket, 503);
      return;
    }
    const releaseIncompleteUpgrade = () => budget.release(reservation);
    socket.once("close", releaseIncompleteUpgrade);
    try {
      wss.handleUpgrade(request, socket, head, (ws) => {
        socket.off("close", releaseIncompleteUpgrade);
        const session = new PeerSession(ws, reservation, budget, registry, transports, limits, logger, () => sessions.delete(session));
        sessions.add(session);
        session.start();
      });
    } catch {
      socket.off("close", releaseIncompleteUpgrade);
      budget.release(reservation);
      socket.destroy();
    }
  });

  await listen(server, host, port);
  const address = server.address();
  if (address === null || typeof address === "string") {
    await closeServerImmediately(server);
    throw new Error("relay did not bind a TCP port");
  }

  let closePromise: Promise<void> | undefined;
  return {
    port: address.port,
    close(): Promise<void> {
      if (closePromise !== undefined) return closePromise;
      closing = true;
      closePromise = shutdown(server, wss, sessions, httpSockets, limits.shutdownTimeoutMs).finally(() => transports.close());
      return closePromise;
    },
  };
}

class PeerSession {
  private state: "hello" | "auth" | "registering" | "ready" | "closed" = "hello";
  private hello?: Hello;
  private nonce?: Buffer;
  private connection?: Peer;
  private timer?: NodeJS.Timeout;
  private heartbeat?: NodeJS.Timeout;
  private closeTimer?: NodeJS.Timeout;
  private awaitingPong = false;
  private cleaned = false;

  constructor(
    private readonly socket: WebSocket,
    private readonly reservation: BudgetReservation,
    private readonly budget: ConnectionBudget,
    private readonly registry: PeerRegistry,
    private readonly transports: TransportPool,
    private readonly limits: RelayLimits,
    private readonly logger: (event: RelayLogEvent) => void,
    private readonly onClosed: () => void,
  ) {
    transports.add(socket, () => {
      this.logger({ event: 'transport_overflow', role: this.connection?.role });
      this.terminate();
    });
  }

  start(): void {
    this.socket.on("message", (data, isBinary) => this.onMessage(data, isBinary));
    this.socket.on("pong", () => { this.awaitingPong = false; });
    this.socket.on("close", () => this.cleanup());
    this.socket.on("error", () => this.terminate());
    this.setDeadline(this.limits.helloTimeoutMs);
  }

  close(): void {
    this.beginClose(CLOSE_GOING_AWAY, "server shutdown");
  }

  terminate(): void {
    this.deactivate();
    this.clearCloseTimer();
    this.socket.terminate();
  }

  private onMessage(data: RawData, isBinary: boolean): void {
    if (this.state === "closed") return;
    if (isBinary) {
      if (this.state !== 'ready') return this.rejectHandshake('binary_handshake');
      return this.handleFile(data);
    }
    const text = rawText(data);
    if (this.state === "hello") this.handleHello(text);
    else if (this.state === "auth") this.handleAuth(text);
    else if (this.state === "ready" || this.state === "registering") this.handleReady(text);
  }

  private handleHello(text: string): void {
    try {
      const hello = parseInbound(helloDirection(text), text);
      if (hello.type !== 'hello') return this.rejectHandshake('invalid_hello');
      const challenge = createChallenge();
      this.hello = hello;
      this.nonce = challenge.nonce;
      this.state = "auth";
      this.setDeadline(this.limits.authTimeoutMs);
      if (!this.transports.send(this.socket, challenge.line)) this.terminate();
    } catch {
      this.rejectHandshake("invalid_hello");
    }
  }

  private handleAuth(text: string): void {
    const hello = this.hello;
    const nonce = this.nonce;
    if (!hello || !nonce || !verifyAuth(hello.pubkey, nonce, text)) return this.rejectHandshake('invalid_auth');
    const peer: Peer = { role: hello.role, id: hello.pubkey, socket: this.socket, disconnect: () => this.terminate() };
    this.connection = peer;
    this.hello = undefined;
    this.nonce = undefined;
    this.logger({ event: 'authenticated', role: peer.role });
    if (peer.role === 'host') {
      this.state = 'registering';
      this.setDeadline(this.limits.registrationTimeoutMs);
      return;
    }
    this.markReady();
    this.registry.ready(peer);
  }

  private markReady(): void {
    if (this.state === 'closed') return;
    this.state = 'ready';
    this.clearDeadline();
    this.budget.authenticate(this.reservation);
    this.startHeartbeat();
  }

  private handleFile(data: RawData): void {
    const peer = this.connection;
    if (!peer) return;
    try {
      // ws 默认 nodebuffer；完整二进制 message 不经过文本转换。
      if (!Buffer.isBuffer(data)) throw new TypeError('expected a binary buffer');
      if (peer.role === 'owner') {
        const frame = decodeFileRoute('ownerToRelay', data);
        return this.ack(frame.route.route_id, () => this.registry.routeFileOwner(peer, frame));
      }
      const frame = decodeFileRoute('hostToRelay', data);
      return this.ack(frame.route.route_id, () => this.registry.routeFileHost(peer, frame));
    } catch {
      this.logger({ event: 'frame_dropped', role: peer.role, outcome: 'invalid' });
    }
  }

  private handleReady(text: string): void {
    const peer = this.connection;
    if (!peer) return;
    try {
      if (peer.role === 'owner') {
        const frame = parseInbound('ownerToRelay', text);
        switch (frame.type) {
          case 'subscribe_devices': return this.registry.subscribe(peer, frame);
          case 'resolve_pairing_code': return this.registry.resolve(peer, frame);
          case 'route_credit': this.transports.credit(this.socket, frame.delivery_id); return;
          case 'route': return this.ack(frame.route_id, () => this.registry.routeOwner(peer, frame));
        }
      } else {
        const frame = parseInbound('hostToRelay', text);
        if (this.state === 'registering') {
          if (frame.type !== 'device_snapshot') return this.rejectHandshake('registration_required');
          if (this.registry.snapshot(peer, frame)) this.markReady();
          return;
        }
        switch (frame.type) {
          case 'acl_update': return this.registry.acl(peer, frame);
          case 'endpoint_upsert': case 'endpoint_remove':
            if (this.registry.endpoint(peer, frame) !== 'discovery_limit') return;
            this.logger({ event: 'frame_dropped', role: peer.role, outcome: 'discovery_limit' });
            return peer.disconnect();
          case 'pairing_offer':
            if (!this.registry.offer(peer, frame)) this.logger({ event: 'frame_dropped', role: peer.role, outcome: 'pairing_offer_rejected' });
            return;
          case 'route_credit': this.transports.credit(this.socket, frame.delivery_id); return;
          case 'route': return this.ack(frame.route_id, () => this.registry.routeHost(peer, frame));
        }
      }
      this.logger({ event: 'frame_dropped', role: peer.role, outcome: 'direction' });
    } catch {
      this.logger({ event: 'frame_dropped', role: peer.role, outcome: 'invalid' });
    }
  }

  private ack(routeId: string, route: () => 'accepted' | 'stale' | 'busy' | 'closed' | 'denied'): void {
    const peer = this.connection;
    if (!peer) return;
    let outcome: ReturnType<typeof route>;
    try { outcome = route(); } catch { outcome = 'denied'; }
    const direction = peer.role === 'host' ? 'relayToHost' : 'relayToOwner';
    if (!this.transports.send(this.socket, encodeOuter(direction, { type: 'route_ack', route_id: routeId, outcome }))) this.terminate();
    if (outcome !== 'accepted') this.logger({ event: 'route_dropped', role: peer.role, outcome });
  }

  private rejectHandshake(outcome: string): void {
    this.logger({ event: "connection_rejected", outcome });
    this.beginClose(CLOSE_POLICY_VIOLATION, "policy violation");
  }

  private beginClose(code: number, reason: string): void {
    this.deactivate();
    if (this.socket.readyState === WebSocket.OPEN) {
      this.socket.close(code, reason);
      this.closeTimer = setTimeout(() => this.terminate(), this.limits.shutdownTimeoutMs);
      this.closeTimer.unref();
    } else if (this.socket.readyState !== WebSocket.CLOSED) {
      this.socket.terminate();
    }
  }

  private clearCloseTimer(): void {
    if (this.closeTimer !== undefined) clearTimeout(this.closeTimer);
    this.closeTimer = undefined;
  }

  private setDeadline(milliseconds: number): void {
    this.clearDeadline();
    this.timer = setTimeout(() => this.rejectHandshake("auth_timeout"), milliseconds);
    this.timer.unref();
  }

  private clearDeadline(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private startHeartbeat(): void {
    this.heartbeat = setInterval(() => {
      if (this.awaitingPong) {
        this.terminate();
        return;
      }
      if (this.socket.readyState !== WebSocket.OPEN) return;
      this.awaitingPong = true;
      this.socket.ping();
    }, this.limits.heartbeatIntervalMs);
    this.heartbeat.unref();
  }

  private deactivate(): void {
    if (this.state === "closed") return;
    this.state = "closed";
    this.clearDeadline();
    if (this.heartbeat !== undefined) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    const connection = this.connection;
    this.connection = undefined;
    this.hello = undefined;
    this.nonce = undefined;
    if (connection) this.registry.detach(connection);
    else this.transports.remove(this.socket);
    this.budget.releasePending(this.reservation);
  }

  private cleanup(): void {
    if (this.cleaned) return;
    this.cleaned = true;
    const role = this.connection?.role;
    this.deactivate();
    this.clearCloseTimer();
    this.budget.release(this.reservation);
    this.onClosed();
    this.logger({ event: "connection_closed", role });
  }
}

class ConnectionBudget {
  private connections = 0;
  private pending = 0;

  constructor(private readonly maxConnections: number, private readonly maxPending: number) {}

  reserve(): BudgetReservation | undefined {
    if (this.connections >= this.maxConnections || this.pending >= this.maxPending) return undefined;
    this.connections += 1;
    this.pending += 1;
    return { pending: true, released: false };
  }

  authenticate(reservation: BudgetReservation): void {
    this.releasePending(reservation);
  }

  releasePending(reservation: BudgetReservation): void {
    if (!reservation.pending) return;
    reservation.pending = false;
    this.pending -= 1;
  }

  release(reservation: BudgetReservation): void {
    if (reservation.released) return;
    this.releasePending(reservation);
    reservation.released = true;
    this.connections -= 1;
  }
}

function handleHttp(request: IncomingMessage, response: ServerResponse): void {
  if ((request.method === "GET" || request.method === "HEAD") && pathname(request.url) === "/health") {
    response.writeHead(200, { "content-type": "text/plain; charset=utf-8", "content-length": "2" });
    response.end(request.method === "HEAD" ? undefined : "OK");
    return;
  }
  response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
  response.end("Not Found");
}

function pathname(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  try { return new URL(url, "http://relay.invalid").pathname; } catch { return undefined; }
}

function rejectUpgrade(socket: Duplex, status: 404 | 503): void {
  if (!socket.writable) {
    socket.destroy();
    return;
  }
  const reason = status === 404 ? "Not Found" : "Service Unavailable";
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function rawText(data: RawData): string {
  if (typeof data === "string") return data;
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data)).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

function validatePort(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 65_535) throw new Error("port must be an integer from 0 to 65535");
  return value;
}

function safeLogger(logger: StartRelayOptions["logger"]): (event: RelayLogEvent) => void {
  if (logger === undefined) return () => undefined;
  return (event) => { try { logger(event); } catch { /* Logging cannot affect routing. */ } };
}

function listen(server: Server, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(port, host, () => {
      server.off("error", onError);
      resolve();
    });
  });
}

function closeServerImmediately(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function shutdown(
  server: Server,
  wss: WebSocketServer,
  sessions: Set<PeerSession>,
  sockets: Set<Socket>,
  timeoutMs: number,
): Promise<void> {
  for (const session of [...sessions]) session.close();
  const serverClosed = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeIdleConnections();
  let deadline: NodeJS.Timeout | undefined;
  const forced = new Promise<void>((resolve) => {
    deadline = setTimeout(() => {
      for (const session of [...sessions]) session.terminate();
      for (const socket of [...sockets]) socket.destroy();
      server.closeAllConnections();
      resolve();
    }, timeoutMs);
  });
  await Promise.race([serverClosed, forced]);
  if (deadline !== undefined) clearTimeout(deadline);
  if (sessions.size > 0) {
    for (const session of [...sessions]) session.terminate();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  await new Promise<void>((resolve) => wss.close(() => resolve()));
}
