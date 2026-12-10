import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PKCE_FILE = path.join(ROOT_DIR, '.openrouter-pkce');
const ENV_FILE = path.join(ROOT_DIR, '.env');

function toBase64Url(buf) {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

async function runStart() {
  const verifier = toBase64Url(crypto.randomBytes(32));
  const challenge = toBase64Url(crypto.createHash('sha256').update(verifier).digest());

  await fs.writeFile(PKCE_FILE, verifier, { encoding: 'utf8', mode: 0o600 });

  const params = new URLSearchParams({
    code_challenge: challenge,
    code_challenge_method: 'S256',
    key_label: 'lockin',
    limit: '10',
    expiration: '30-days'
  });

  console.log(`https://openrouter.ai/auth?${params.toString()}`);
}

async function runFinish(code) {
  const trimmedCode = String(code || '').trim();
  if (!trimmedCode) {
    console.error('Usage: node scripts/openrouter-pkce.mjs finish <code>');
    process.exit(1);
  }

  let verifier;
  try {
    verifier = (await fs.readFile(PKCE_FILE, 'utf8')).trim();
  } catch {
    console.error('Missing .openrouter-pkce verifier. Run "start" first.');
    process.exit(1);
  }

  if (!verifier) {
    console.error('Saved .openrouter-pkce verifier is empty.');
    process.exit(1);
  }

  const res = await fetch('https://openrouter.ai/api/v1/auth/keys', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code: trimmedCode,
      code_verifier: verifier,
      code_challenge_method: 'S256'
    })
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || typeof data?.key !== 'string' || !data.key.trim()) {
    const errMsg = data?.error?.message || data?.message || `HTTP ${res.status}`;
    console.error(`Failed to exchange OAuth code: ${errMsg}`);
    process.exit(1);
  }

  let existingLines = [];
  try {
    const rawEnv = await fs.readFile(ENV_FILE, 'utf8');
    existingLines = rawEnv
      .split(/\r?\n/)
      .filter((line) => line.trim() !== '' && !line.startsWith('OPENROUTER_API_KEY='));
  } catch {
    existingLines = [];
  }

  existingLines.push(`OPENROUTER_API_KEY=${data.key.trim()}`);
  await fs.writeFile(ENV_FILE, `${existingLines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
  await fs.unlink(PKCE_FILE).catch(() => {});

  console.log('Saved OPENROUTER_API_KEY to .env and removed .openrouter-pkce.');
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === 'start') {
  await runStart();
} else if (cmd === 'finish') {
  await runFinish(arg);
} else {
  console.error('Usage: node scripts/openrouter-pkce.mjs <start|finish <code>>');
  process.exit(1);
}
