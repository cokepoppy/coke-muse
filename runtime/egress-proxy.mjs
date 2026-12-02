import { lookup } from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';
import { timingSafeEqual } from 'node:crypto';

const host = process.env.HOST || '0.0.0.0';
const port = Number(process.env.PORT || 3129);
const proxyToken = process.env.MUSE_EGRESS_TOKEN || '';
const upstreamHost = 'api.deepseek.com';
const upstreamPort = 443;
const maxTunnels = 32;
const activeTunnels = new Set();
let pendingTunnels = 0;

if (!proxyToken) {
  process.stderr.write('Egress proxy token is not configured.\n');
  process.exit(1);
}

function matchesToken(received) {
  const left = Buffer.from(received || '');
  const right = Buffer.from(proxyToken);
  return left.length === right.length && timingSafeEqual(left, right);
}

function isPublicIpv4(address) {
  if (net.isIP(address) !== 4) return false;
  const [a, b, c, d] = address.split('.').map(Number);
  const value = (((a << 24) | (b << 16) | (c << 8) | d) >>> 0);
  const blocked = [
    [0x00000000, 8], [0x0a000000, 8], [0x64400000, 10], [0x7f000000, 8],
    [0xa9fe0000, 16], [0xac100000, 12], [0xc0000000, 24], [0xc0000200, 24],
    [0xc0586300, 24], [0xc0a80000, 16], [0xc6120000, 15], [0xc6336400, 24],
    [0xcb007100, 24], [0xe0000000, 4], [0xf0000000, 4],
  ];
  return !blocked.some(([network, prefix]) => {
    const size = 2 ** (32 - prefix);
    return value >= network && value < network + size;
  });
}

function rejectTunnel(client, status, message) {
  if (client.destroyed) return;
  client.end(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function connectToAddress(address) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: address, port: upstreamPort });
    const timer = setTimeout(() => socket.destroy(new Error('connect_timeout')), 8_000);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function openUpstream() {
  const resolved = await lookup(upstreamHost, { all: true, verbatim: true });
  const addresses = resolved.map(result => result.address).filter(isPublicIpv4);
  if (addresses.length === 0) throw new Error('no_public_upstream_address');
  let lastError;
  for (const address of addresses) {
    try { return await connectToAddress(address); } catch (error) { lastError = error; }
  }
  throw lastError || new Error('upstream_unavailable');
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end('{"status":"ok"}');
    return;
  }
  res.writeHead(405, { connection: 'close' }).end();
});

server.on('connect', async (req, client, head) => {
  if (!matchesToken(req.headers['proxy-authorization']?.replace(/^Bearer\s+/i, ''))) {
    rejectTunnel(client, 407, 'Proxy Authentication Required');
    return;
  }
  if (req.url !== `${upstreamHost}:${upstreamPort}`) {
    rejectTunnel(client, 403, 'Forbidden');
    return;
  }
  if (activeTunnels.size + pendingTunnels >= maxTunnels) {
    rejectTunnel(client, 503, 'Service Unavailable');
    return;
  }

  pendingTunnels += 1;
  let upstream;
  try {
    upstream = await openUpstream();
  } catch {
    rejectTunnel(client, 502, 'Bad Gateway');
    return;
  } finally {
    pendingTunnels -= 1;
  }
  if (client.destroyed) {
    upstream.destroy();
    return;
  }

  activeTunnels.add(upstream);
  upstream.setTimeout(240_000, () => upstream.destroy(new Error('tunnel_idle_timeout')));
  const cleanup = () => {
    activeTunnels.delete(upstream);
    upstream.destroy();
  };
  client.once('close', cleanup);
  client.once('error', cleanup);
  upstream.once('close', () => {
    activeTunnels.delete(upstream);
    if (!client.destroyed) client.destroy();
  });
  upstream.once('error', () => {
    activeTunnels.delete(upstream);
    if (!client.destroyed) client.destroy();
  });
  client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  if (head.length > 0) upstream.write(head);
  client.pipe(upstream);
  upstream.pipe(client);
});

server.headersTimeout = 10_000;
server.requestTimeout = 10_000;
server.keepAliveTimeout = 5_000;
server.listen(port, host, () => {
  process.stdout.write(`Muse fixed egress proxy listening on ${host}:${port}.\n`);
});

async function closeProxy() {
  server.close();
  for (const tunnel of activeTunnels) tunnel.destroy();
}

process.once('SIGTERM', closeProxy);
process.once('SIGINT', closeProxy);
