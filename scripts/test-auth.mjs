import assert from 'node:assert/strict';
import { randomBytes, scryptSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
process.env.MUSE_BROWSER_TOKEN = '';
const password = 'MuseAuthIntegrationOnly-2026!';
const salt = randomBytes(16);
const key = scryptSync(password, salt, 64, {
  N: 32_768,
  r: 8,
  p: 1,
  maxmem: 64 * 1024 * 1024,
});
process.env.MUSE_AUTH_USERNAME = 'muse';
process.env.MUSE_AUTH_PASSWORD_HASH = `scrypt-v1.${salt.toString('base64url')}.${key.toString('base64url')}`;

const { createHatchServer } = await import('../dist/backend/server.js');
const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'coke-muse-auth-'));
const server = createHatchServer({ rootWorkspaceDir: workspaceRoot });

try {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const forwardedHeaders = {
    'x-forwarded-host': 'muse.example',
    'x-forwarded-proto': 'https',
    'x-forwarded-prefix': '/muse',
    'x-real-ip': '192.0.2.10',
    origin: 'https://muse.example',
  };

  const pageResponse = await fetch(`${base}/`);
  assert.equal(pageResponse.status, 200);
  const page = await pageResponse.text();
  assert.match(page, /登录你的 Muse/);
  assert.match(page, /id="login-username"/);
  assert.doesNotMatch(page, /fill-alex|fill-sarah|MuseDemo2026!|MusePower2026!/);

  const healthResponse = await fetch(`${base}/api/health`);
  assert.equal(healthResponse.status, 200);
  const health = await healthResponse.json();
  assert.equal(health.status, 'ok');
  assert.equal(Object.hasOwn(health, 'demoAccounts'), false);

  const unauthenticated = await fetch(`${base}/api/library/artifacts`);
  assert.equal(unauthenticated.status, 401);
  await unauthenticated.json();

  const invalid = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { ...forwardedHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'muse', password: 'incorrect' }),
  });
  assert.equal(invalid.status, 401);
  assert.equal(invalid.headers.get('set-cookie'), null);
  await invalid.json();

  const blockedIp = '192.0.2.88';
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const failed = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-real-ip': blockedIp },
      body: JSON.stringify({ username: 'muse', password: 'incorrect' }),
    });
    assert.equal(failed.status, 401);
    await failed.json();
  }
  const throttled = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-real-ip': blockedIp },
    body: JSON.stringify({ username: 'muse', password }),
  });
  assert.equal(throttled.status, 429);
  assert.ok(Number(throttled.headers.get('retry-after')) > 0);
  await throttled.json();

  const loginResponse = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { ...forwardedHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'MUSE', password }),
  });
  assert.equal(loginResponse.status, 200);
  const login = await loginResponse.json();
  assert.equal(login.user.email, 'muse');
  assert.equal(login.user.displayName, 'Muse');
  assert.equal(Object.hasOwn(login, 'token'), false);
  const setCookie = loginResponse.headers.get('set-cookie') ?? '';
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /Secure/i);
  assert.match(setCookie, /SameSite=Lax/i);
  assert.match(setCookie, /Path=\/muse\//i);
  assert.match(setCookie, /Max-Age=43200/i);
  const cookie = setCookie.split(';', 1)[0];
  assert.match(cookie, /^muse_session=[A-Za-z0-9_-]{40,}$/);
  assert.equal(JSON.stringify(login).includes(password), false);

  const authenticated = await fetch(`${base}/api/auth/me`, {
    headers: { ...forwardedHeaders, cookie },
  });
  assert.equal(authenticated.status, 200);
  const session = await authenticated.json();
  assert.equal(session.user.displayName, 'Muse');

  const csrf = await fetch(`${base}/api/auth/logout`, {
    method: 'POST',
    headers: {
      ...forwardedHeaders,
      origin: 'https://attacker.example',
      cookie,
      'content-type': 'application/json',
    },
    body: '{}',
  });
  assert.equal(csrf.status, 403);
  await csrf.json();

  const logout = await fetch(`${base}/api/auth/logout`, {
    method: 'POST',
    headers: { ...forwardedHeaders, cookie, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('set-cookie') ?? '', /Max-Age=0/i);
  await logout.json();
  const expired = await fetch(`${base}/api/auth/me`, { headers: { ...forwardedHeaders, cookie } });
  assert.equal(expired.status, 401);
  await expired.json();

  const savedUsername = process.env.MUSE_AUTH_USERNAME;
  const savedPasswordHash = process.env.MUSE_AUTH_PASSWORD_HASH;
  delete process.env.MUSE_AUTH_USERNAME;
  delete process.env.MUSE_AUTH_PASSWORD_HASH;
  process.env.NODE_ENV = 'production';
  assert.throws(() => createHatchServer({ rootWorkspaceDir: path.join(workspaceRoot, 'must-not-exist') }), /MUSE_AUTH_USERNAME/);
  process.env.MUSE_AUTH_USERNAME = savedUsername;
  process.env.MUSE_AUTH_PASSWORD_HASH = savedPasswordHash;

  process.stdout.write('Muse auth integration checks passed.\n');
} finally {
  await new Promise((resolve) => server.close(() => resolve()));
  await rm(workspaceRoot, { recursive: true, force: true });
}
