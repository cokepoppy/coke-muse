import assert from 'node:assert/strict';

const rawBase = process.argv[2] || 'http://127.0.0.1:18081/';
const base = rawBase.endsWith('/') ? rawBase : `${rawBase}/`;
const origin = new URL(base).origin;
const chunks = [];
for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
const password = Buffer.concat(chunks).toString('utf8').replace(/[\r\n]+$/, '');
assert.ok(password.length > 0, 'provide the Muse password on stdin');

const page = await fetch(base, { redirect: 'error', cache: 'no-store' });
assert.equal(page.status, 200, 'the Muse page should load without a browser-native auth challenge');
assert.equal(page.headers.get('www-authenticate'), null);
const html = await page.text();
assert.match(html, /登录你的 Muse/);
assert.match(html, /id="login-username"/);

const endpoint = (path) => new URL(path, base);
const meWithoutSession = await fetch(endpoint('api/auth/me'), { redirect: 'error' });
assert.equal(meWithoutSession.status, 401);
await meWithoutSession.arrayBuffer();

const login = await fetch(endpoint('api/auth/login'), {
  method: 'POST',
  redirect: 'error',
  headers: { origin, 'content-type': 'application/json' },
  body: JSON.stringify({ username: 'muse', password }),
});
assert.equal(login.status, 200, 'the configured Muse credentials should create a session');
const loginData = await login.json();
assert.equal(loginData.user.email, 'muse');
assert.equal(loginData.user.displayName, 'Muse');
assert.equal(Object.hasOwn(loginData, 'token'), false, 'session tokens must not be returned to page JavaScript');
const setCookie = login.headers.get('set-cookie') ?? '';
assert.match(setCookie, /HttpOnly/i);
assert.match(setCookie, /SameSite=Lax/i);
assert.match(setCookie, /Max-Age=43200/i);
if (new URL(base).protocol === 'https:') assert.match(setCookie, /Secure/i);
if (new URL(base).pathname.startsWith('/muse/')) assert.match(setCookie, /Path=\/muse\//i);
const cookie = setCookie.split(';', 1)[0];
assert.match(cookie, /^muse_session=[A-Za-z0-9_-]{40,}$/);

const meWithSession = await fetch(endpoint('api/auth/me'), { headers: { cookie }, cache: 'no-store' });
assert.equal(meWithSession.status, 200);
const profile = await meWithSession.json();
assert.equal(profile.user.displayName, 'Muse');

const csrf = await fetch(endpoint('api/auth/logout'), {
  method: 'POST',
  headers: { origin: 'https://attacker.invalid', 'content-type': 'application/json', cookie },
  body: '{}',
});
assert.equal(csrf.status, 403);
await csrf.arrayBuffer();

const logout = await fetch(endpoint('api/auth/logout'), {
  method: 'POST',
  headers: { origin, 'content-type': 'application/json', cookie },
  body: '{}',
});
assert.equal(logout.status, 200);
assert.match(logout.headers.get('set-cookie') ?? '', /Max-Age=0/i);
await logout.json();
const meAfterLogout = await fetch(endpoint('api/auth/me'), { headers: { cookie }, cache: 'no-store' });
assert.equal(meAfterLogout.status, 401);
await meAfterLogout.arrayBuffer();

process.stdout.write('Live Muse login, session, CSRF, logout, and page checks passed.\n');
