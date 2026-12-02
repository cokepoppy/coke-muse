import { randomBytes, scryptSync } from 'node:crypto';
import { chmod, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const keyPath = process.argv[2];
if (!keyPath) {
  process.stderr.write('Usage: npm run configure:local -- /absolute/path/to/protected/deepseek-key\n');
  process.exit(2);
}

const absoluteKeyPath = path.resolve(keyPath);
const keyStat = await stat(absoluteKeyPath).catch(() => null);
if (!keyStat?.isFile() || (keyStat.mode & 0o077) !== 0) {
  process.stderr.write('The DeepSeek key file must exist and be accessible only by its owner.\n');
  process.exit(2);
}

const envFile = path.resolve('.env');
const loginPassword = randomBytes(32).toString('hex');
const loginSalt = randomBytes(16);
const loginKey = scryptSync(loginPassword, loginSalt, 64, {
  N: 32_768,
  r: 8,
  p: 1,
  maxmem: 64 * 1024 * 1024,
});
const body = [
  `DEEPSEEK_KEY_FILE=${JSON.stringify(absoluteKeyPath)}`,
  'MUSE_AUTH_USERNAME=muse',
  `MUSE_AUTH_PASSWORD_HASH=scrypt-v1.${loginSalt.toString('base64url')}.${loginKey.toString('base64url')}`,
  `MUSE_RUNTIME_TOKEN=${randomBytes(32).toString('hex')}`,
  `MUSE_GATEWAY_TOKEN=${randomBytes(32).toString('hex')}`,
  `MUSE_EGRESS_TOKEN=${randomBytes(32).toString('hex')}`,
  `MUSE_BROWSER_TOKEN=${randomBytes(32).toString('hex')}`,
  `MUSE_BROWSER_MCP_TOKEN=${randomBytes(32).toString('hex')}`,
  `MUSE_BROWSER_EGRESS_TOKEN=${randomBytes(32).toString('hex')}`,
  '',
].join('\n');

try {
  await writeFile(envFile, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  await chmod(envFile, 0o600);
} catch (error) {
  if (error?.code === 'EEXIST') {
    process.stderr.write('A local .env file already exists; it was left unchanged.\n');
    process.exit(1);
  }
  throw error;
}

process.stdout.write('Created a private .env file. The DeepSeek key value was not read or copied.\n');
process.stdout.write(`Muse login username: muse\nMuse login password (save this once): ${loginPassword}\n`);
