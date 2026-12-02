import { lookup } from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import ipaddr from 'ipaddr.js';

const host = process.env.HOST || '0.0.0.0';
const port = Number(process.env.PORT || 3130);
const proxyToken = process.env.MUSE_BROWSER_EGRESS_TOKEN || '';
const maxTunnels = 8;
const maxPending = 8;
const activeTunnels = new Set();
let pendingTunnels = 0;

if (!proxyToken) {
  process.stderr.write('Browser egress token is not configured.\n');
  process.exit(1);
}

function safeEqual(leftText, rightText) {
  const left = Buffer.from(leftText || '');
  const right = Buffer.from(rightText || '');
  return left.length === right.length && timingSafeEqual(left, right);
}

function hasProxyAuth(header) {
  if (typeof header !== 'string') return false;
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header);
  if (!match) return false;
  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const separator = decoded.indexOf(':');
  if (separator < 0 || decoded.slice(0, separator) !== 'muse-browser') return false;
  return safeEqual(decoded.slice(separator + 1), proxyToken);
}

function parseAuthority(authority) {
  const match = /^([a-z0-9.-]+):443$/i.exec(authority || '');
  if (!match) return null;
  const hostname = match[1].toLowerCase();
  if (hostname.length > 253 || hostname.endsWith('.') || net.isIP(hostname) !== 0) return null;
  const labels = hostname.split('.');
  if (labels.length < 2 || labels.some(label => !/^(?!-)[a-z0-9-]{1,63}(?<!-)$/.test(label))) return null;
  return hostname;
}

function isPublicIpv4(address) {
  if (net.isIP(address) !== 4) return false;
  try {
    return ipaddr.parse(address).range() === 'unicast';
  } catch {
    return false;
  }
}

function rejectTunnel(client, status, message) {
  if (client.destroyed) return;
  const challenge = status === 407 ? 'Proxy-Authenticate: Basic realm="Muse Browser Egress"\r\n' : '';
  client.end(`HTTP/1.1 ${status} ${message}\r\n${challenge}Connection: close\r\nContent-Length: 0\r\n\r\n`);
}

function connectToAddress(address, targetPort) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: address, port: targetPort });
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

async function openUpstream(hostname) {
  const resolved = await lookup(hostname, { all: true, family: 4, verbatim: true });
  const addresses = resolved.map(result => result.address);
  if (addresses.length === 0 || addresses.some(address => !isPublicIpv4(address))) {
    throw new Error('non_public_address');
  }
  let lastError;
  for (const address of addresses) {
    try {
      return await connectToAddress(address, 443);
    } catch (error) {
      lastError = error;
    }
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
  if (!hasProxyAuth(req.headers['proxy-authorization'])) {
    rejectTunnel(client, 407, 'Proxy Authentication Required');
    return;
  }
  const hostname = parseAuthority(req.url);
  if (!hostname) {
    rejectTunnel(client, 403, 'Forbidden');
    return;
  }
  if (activeTunnels.size >= maxTunnels || pendingTunnels >= maxPending) {
    rejectTunnel(client, 503, 'Service Unavailable');
    return;
  }

  pendingTunnels += 1;
  let upstream;
  try {
    upstream = await openUpstream(hostname);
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
  upstream.setTimeout(120_000, () => upstream.destroy(new Error('tunnel_idle_timeout')));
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
  process.stdout.write(`Muse Browser egress proxy listening on ${host}:${port}.\n`);
});

async function closeProxy() {
  server.close();
  for (const tunnel of activeTunnels) tunnel.destroy();
}

process.once('SIGTERM', closeProxy);
process.once('SIGINT', closeProxy);
