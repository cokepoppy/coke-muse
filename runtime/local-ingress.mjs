import http from 'node:http';

const host = process.env.HOST || '0.0.0.0';
const port = Number(process.env.PORT || 8080);
const upstream = new URL(process.env.MUSE_UPSTREAM || 'http://muse-web:8080');
const hopByHopHeaders = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

const server = http.createServer({ maxHeaderSize: 16 * 1024 }, (req, res) => {
  if (req.method === 'CONNECT' || req.headers.upgrade) {
    res.writeHead(405, { 'Connection': 'close', 'Content-Length': '0' });
    res.end();
    return;
  }

  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (!hopByHopHeaders.has(name) && value !== undefined) headers[name] = value;
  }
  headers.host = upstream.host;
  headers['x-forwarded-for'] = req.socket.remoteAddress || '';
  const forwardedProto = req.headers['x-forwarded-proto'];
  headers['x-forwarded-proto'] = forwardedProto === 'https' || forwardedProto === 'http'
    ? forwardedProto
    : 'http';
  headers['x-forwarded-host'] = req.headers.host || '';

  const upstreamRequest = http.request({
    hostname: upstream.hostname,
    port: Number(upstream.port || 80),
    method: req.method,
    path: req.url || '/',
    headers,
    maxHeaderSize: 16 * 1024,
  }, (upstreamResponse) => {
    res.writeHead(upstreamResponse.statusCode || 502, upstreamResponse.headers);
    upstreamResponse.pipe(res);
  });

  upstreamRequest.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Muse local upstream unavailable.');
    } else {
      res.destroy();
    }
  });
  req.pipe(upstreamRequest);
});

server.listen(port, host, () => {
  process.stdout.write(`Local ingress relay listening on ${host}:${port}\n`);
});

server.on('error', (error) => {
  process.stderr.write(`Local ingress relay failed: ${error.code || 'ERROR'}\n`);
  process.exitCode = 1;
});
