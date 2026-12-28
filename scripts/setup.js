// Creates the two Sprites and the two connectors, then starts Red Phone.
//   node --env-file=.env scripts/setup.js
import { readdir, readFile } from 'node:fs/promises';
import { createSprites } from '../src/sprites.js';

const API = 'https://api.sprites.dev/v1';
const DESK = 'red-phone';
const WORKER = 'red-phone-worker';
const DIR = '/home/sprite/work';
const env = (name) => process.env[name] || (() => { throw new Error(`Set ${name} (see .env.example)`); })();
const token = env('SPRITES_TOKEN');

async function api(method, path, body, raw = false) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'Sprites-Api-Version': '2026-12-01',
      'content-type': raw ? 'application/octet-stream' : 'application/json'
    },
    body: raw ? body : body && JSON.stringify(body)
  });
  const text = await response.text();
  if (!response.ok) throw Object.assign(new Error(`${method} ${path}: ${response.status} ${text.slice(0, 400)}`), { status: response.status });
  // Some routes stream one JSON object per line.
  const events = text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const failed = events.find((e) => e.type === 'error');
  if (failed) throw new Error(`${method} ${path}: ${JSON.stringify(failed)}`);
  return events.at(-1);
}

const sprites = createSprites({ api: API, token });
async function run(name, command, dir) {
  const result = await sprites.exec(name, { command, dir, timeoutMs: 300_000 });
  if (result.code !== 0) throw new Error(`${name}: ${command}\n${result.stderr || result.stdout}`);
  return result.stdout.trim();
}
const upload = async (name, path, data) =>
  api('PUT', `/sprites/${name}/fs/write?path=${encodeURIComponent(path)}&mkdirParents=true`, data, true);
const create = (body) => api('POST', '/sprites', body).catch((e) => { if (e.status !== 409) throw e; });

console.log('1. The Sprite the agent works on: sealed off from the internet');
await create({ name: WORKER, labels: [WORKER] });
await run(WORKER, `command -v sqlite3 || (sudo apt-get update -q && sudo apt-get install -y -q sqlite3); mkdir -p ${DIR}`);
await upload(WORKER, '/tmp/make-shop.py', await readFile(new URL('../demo/make-shop.py', import.meta.url)));
await run(WORKER, 'rm -rf ./* && python3 /tmp/make-shop.py', DIR);
await api('POST', `/sprites/${WORKER}/policy/network`, { rules: [{ domain: '*', action: 'deny' }] });

console.log('2. The Sprite that holds the gate and the agent');
await create({ name: DESK, labels: [DESK], config: { auto_idle: false } });
for (const folder of ['src', 'src/providers', 'public']) {
  const root = new URL(`../${folder}/`, import.meta.url);
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isFile()) await upload(DESK, `/home/sprite/red-phone/${folder}/${entry.name}`, await readFile(new URL(entry.name, root)));
  }
}
await upload(DESK, '/home/sprite/red-phone/package.json', await readFile(new URL('../package.json', import.meta.url)));

console.log('3. Connectors: the keys stay with Fly.io');
const only = () => ({ sprite_labels: [DESK] });
const custom = async (body) => (await api('POST', '/oauth/connections/custom_api', body)).connection;
const plivo = await custom({
  name: 'red-phone-plivo',
  base_api_url: `https://api.plivo.com/v1/Account/${env('PLIVO_AUTH_ID')}`,
  access_token: Buffer.from(`${env('PLIVO_AUTH_ID')}:${env('PLIVO_AUTH_TOKEN')}`).toString('base64'),
  auth_header_prefix: 'Basic',
  access_policy: only()
});
const { connection: model } = await api('POST', '/oauth/connections/api_key', { provider: 'gemini', api_key: env('GEMINI_API_KEY'), access_policy: only() });

// Fly.io does not let a connector reach the Sprites API itself, so the gate gets
// a key of its own. It works on the worker and its copies and nothing else.
const { token: narrow } = await api('POST', '/tokens', {
  description: 'red-phone gate', ttl: 30 * 86400, name_prefix: WORKER,
  sprites: { '*': ['read', 'create', 'start', 'stop', 'destroy', 'exec', 'fs', 'checkpoint', 'restore', 'fork',
    'services', 'automations'] } // a restore replaces these two, so it needs them
});

console.log('4. Start');
const gateway = 'http://sprite.internal/v1/gateway';
const { organization } = await api('GET', `/sprites/${DESK}`);
await api('PUT', `/sprites/${DESK}/services/phone`, { endpoint: { port: 8081, protocol: 'http' } });
await api('PUT', `/sprites/${DESK}/services/http`, {
  endpoint: { port: 8080, protocol: 'http' },
  restart: 'always',
  process: {
    argv: ['node', 'src/server.js'],
    cwd: '/home/sprite/red-phone',
    env: {
      OWNER_PHONE: env('OWNER_PHONE'),
      PHONE_FROM: env('PHONE_FROM'),
      PHONE_GATEWAY: `${gateway}/custom_api/${plivo.id}`,
      PUBLIC_URL: `https://phone--${DESK}--default--${organization}.sprites.app`,
      SPRITES_API: API,
      SPRITES_TOKEN: narrow,
      WORKER_SPRITE: WORKER,
      WORKER_DIR: DIR,
      MODEL_GATEWAY: `${gateway}/gemini/${model.id}`,
      MODEL: process.env.MODEL || 'gemini-helium',
      CALL_LANGUAGE: process.env.CALL_LANGUAGE || 'en-IN'
    }
  }
});
// Only the phone company's callbacks are public. The owner's page needs a Fly.io sign-in.
await api('PUT', `/sprites/${DESK}`, { url_settings: { services: { phone: { auth: 'public' } } } });
console.log(`Ready: ${(await api('GET', `/sprites/${DESK}`)).url}`);
