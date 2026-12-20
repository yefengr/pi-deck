import { once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';

export async function hostRelayTunnel(t, port, intercept) {
  const tunnel = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: false });
  const sockets = new Set();
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    await new Promise((done) => tunnel.close(done));
  });
  tunnel.on('connection', (host) => {
    const relay = new WebSocket(`ws://127.0.0.1:${port}`);
    sockets.add(host); sockets.add(relay);
    const forward = [];
    relay.on('open', () => { for (const text of forward.splice(0)) relay.send(text); });
    host.on('message', (data) => {
      const text = data.toString();
      if (relay.readyState === WebSocket.OPEN) relay.send(text);
      else forward.push(text);
    });
    relay.on('message', (data) => {
      const text = data.toString();
      if (!intercept(host, JSON.parse(text), text)) host.send(text);
    });
    host.on('error', () => relay.terminate());
    relay.on('error', () => host.terminate());
    host.on('close', () => { sockets.delete(host); relay.terminate(); });
    relay.on('close', () => { sockets.delete(relay); host.terminate(); });
  });
  await once(tunnel, 'listening');
  return tunnel.address().port;
}

export async function delayHostRouteAcks(t, port, delayMs) {
  const pending = new Set();
  let delayed = 0;
  const tunnelPort = await hostRelayTunnel(t, port, (host, frame, text) => {
    if (frame.type !== 'route_ack') return false;
    delayed += 1;
    const timer = setTimeout(() => {
      pending.delete(timer);
      if (host.readyState === WebSocket.OPEN) host.send(text);
    }, delayMs);
    pending.add(timer);
    return true;
  });
  t.after(() => { for (const timer of pending) clearTimeout(timer); });
  return { port: tunnelPort, get delayed() { return delayed; } };
}
