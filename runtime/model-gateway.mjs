import { readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import https from 'node:https';
import http from 'node:http';
import { HttpsProxyAgent } from 'https-proxy-agent';

const host = process.env.HOST || '0.0.0.0';
const port = Number(process.env.PORT || 8081);
const keyFile = process.env.DEEPSEEK_API_KEY_FILE || '/run/secrets/deepseek_api_key';
const gatewayToken = process.env.MUSE_GATEWAY_TOKEN || '';
const egressToken = process.env.MUSE_EGRESS_TOKEN || '';
const egressProxyUrl = 'http://muse-egress-proxy:3129';
const maxBodyBytes = 256 * 1024;

let apiKey = '';
try {
  apiKey = (await readFile(keyFile, 'utf8')).trim();
} catch {
  process.stderr.write('Model gateway cannot read the configured DeepSeek credential file.\n');
  process.exit(1);
}
if (!apiKey || apiKey.length > 512 || !gatewayToken || !egressToken) {
  process.stderr.write('Model gateway credentials are not configured.\n');
  process.exit(1);
}
const upstreamAgent = new HttpsProxyAgent(egressProxyUrl, {
  headers: { 'proxy-authorization': `Bearer ${egressToken}` },
  keepAlive: false,
});

function matchesToken(received) {
  const left = Buffer.from(received || '');
  const right = Buffer.from(gatewayToken);
  return left.length === right.length && requireTimingSafeEqual(left, right);
}

function requireTimingSafeEqual(left, right) {
  // The fixed-size bearer check stays independent of key-file contents.
  return timingSafeEqual(left, right);
}

async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += bytes.length;
    if (total > maxBodyBytes) throw Object.assign(new Error('too_large'), { status: 413 });
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end('{"status":"ok"}');
    return;
  }
  if (!matchesToken(req.headers.authorization?.replace(/^Bearer\s+/i, ''))) {
    res.writeHead(401).end();
    return;
  }

  const pathname = req.url;
  const allowedRead = req.method === 'GET' && pathname === '/models';
  const allowedChat = req.method === 'POST' && pathname === '/chat/completions';
  if (!allowedRead && !allowedChat) {
    res.writeHead(404).end();
    return;
  }

  try {
    let body = Buffer.alloc(0);
    if (allowedChat) {
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
        res.writeHead(415).end();
        return;
      }
      body = await readBody(req);
      let request;
      try { request = JSON.parse(body.toString('utf8')); } catch { throw Object.assign(new Error('invalid_json'), { status: 400 }); }
      if (!request || request.model !== 'deepseek-flash'
        || (Number(request.max_tokens) > 8192)
        || (Number(request.max_completion_tokens) > 8192)) {
        res.writeHead(400).end();
        return;
      }
    }

    const upstream = https.request({
      hostname: 'api.deepseek.com',
      port: 443,
      path: pathname,
      method: req.method,
      servername: 'api.deepseek.com',
      agent: upstreamAgent,
      headers: {
        host: 'api.deepseek.com',
        authorization: `Bearer ${apiKey}`,
        accept: req.headers.accept === 'text/event-stream' ? 'text/event-stream' : 'application/json',
        ...(allowedChat ? { 'content-type': 'application/json', 'content-length': String(body.length) } : {}),
      },
    }, upstreamResponse => {
      const headers = { 'content-type': upstreamResponse.headers['content-type'] || 'application/json' };
      if (upstreamResponse.headers['cache-control']) headers['cache-control'] = upstreamResponse.headers['cache-control'];
      res.writeHead(upstreamResponse.statusCode || 502, headers);
      upstreamResponse.pipe(res);
    });
    upstream.setTimeout(180_000, () => upstream.destroy(new Error('upstream_timeout')));
    upstream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
        res.end('{"error":"Model gateway upstream unavailable."}');
      } else {
        res.destroy();
      }
    });
    res.on('close', () => { if (!res.writableEnded) upstream.destroy(); });
    if (body.length) upstream.end(body);
    else upstream.end();
  } catch (error) {
    const status = Number(error?.status) === 413 ? 413 : Number(error?.status) === 400 ? 400 : 502;
    res.writeHead(status).end();
  }
});

server.headersTimeout = 10_000;
server.requestTimeout = 30_000;
server.keepAliveTimeout = 5_000;
server.listen(port, host, () => {
  process.stdout.write(`Muse model gateway listening on ${host}:${port}.\n`);
});
