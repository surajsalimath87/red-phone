// Two web servers in one process:
//   PHONE_PORT  public, answers only the phone company's callbacks
//   DESK_PORT   private, the owner's page (Fly.io asks for a sign-in)
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { createPhone, readBody } from './phone.js';
import { plivo } from './providers/plivo.js';
import { createSprites } from './sprites.js';
import { createGate } from './gate.js';
import { gemini, runTask } from './agent.js';
import { geminiEars } from './ears.js';

const need = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} (see .env.example)`);
  return value;
};

const owner = need('OWNER_PHONE');
const events = [];
const watchers = new Set();
let busy = false;
let lastCall = Promise.resolve();

function emit(type, data = {}) {
  const event = { ...data, id: events.length, at: Date.now(), type };
  events.push(event);
  console.log(JSON.stringify(event));
  for (const res of watchers) res.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
}

const phone = createPhone({
  provider: plivo({ gateway: need('PHONE_GATEWAY'), from: need('PHONE_FROM') }),
  publicUrl: need('PUBLIC_URL'),
  allowedNumbers: [owner],
  transcribe: geminiEars({ gateway: need('MODEL_GATEWAY'), model: process.env.EARS_MODEL || need('MODEL') }),
  log: (message, data) => console.log(JSON.stringify({ phone: message, ...data }))
});
const gate = createGate({
  sprites: createSprites({ api: need('SPRITES_API'), token: process.env.SPRITES_TOKEN }),
  worker: need('WORKER_SPRITE'),
  dir: need('WORKER_DIR'),
  emit,
  async ring({ steps, onReply, onAnswered }) {
    await lastCall; // the goodbye of an earlier call may still be playing
    const call = phone.startCall({ to: owner, language: process.env.CALL_LANGUAGE || 'en-IN', steps, onReply, onAnswered });
    lastCall = call.done;
    return call.decided;
  }
});
const think = gemini({ gateway: need('MODEL_GATEWAY'), model: need('MODEL') });

async function start(job) {
  busy = true;
  emit('busy', { busy });
  try {
    await job();
  } catch (error) {
    emit('error', { text: error.message });
  } finally {
    await gate.close();
    busy = false;
    emit('busy', { busy });
  }
}

const guarded = (handler) => (req, res) =>
  handler(req, res).catch((error) => {
    console.error(error);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });

const PAGE = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'] };

const desk = guarded(async (req, res) => {
  const path = req.url.split('?')[0];
  if (req.method === 'GET' && PAGE[path]) {
    const [file, type] = PAGE[path];
    res.writeHead(200, { 'content-type': `${type}; charset=utf-8`, 'content-security-policy': "default-src 'self'; frame-ancestors 'none'" });
    return res.end(await readFile(new URL(`../public/${file}`, import.meta.url)));
  }
  if (req.method === 'GET' && path === '/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    const from = Number(req.headers['last-event-id'] ?? -1) + 1;
    for (const event of events.slice(from)) res.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
    watchers.add(res);
    req.on('close', () => watchers.delete(res));
    return;
  }
  // A JSON body cannot be sent by a plain form on another website.
  if (req.method === 'POST' && req.headers['content-type'] === 'application/json' && (path === '/task' || path === '/undo')) {
    const body = JSON.parse((await readBody(req)) || '{}');
    if (busy) return res.writeHead(409).end();
    if (path === '/undo') {
      start(async () => { if (!(await gate.undo())) emit('note', { text: 'There is nothing to undo.' }); });
    } else {
      const task = String(body.task ?? '').trim().slice(0, 2000);
      if (!task) return res.writeHead(400).end();
      emit('task', { text: task });
      start(() => runTask({ task, think, gate, emit }));
    }
    return res.writeHead(202).end();
  }
  res.writeHead(404).end();
});

http.createServer(guarded(async (req, res) => {
  if (!(await phone.handle(req, res))) res.writeHead(404).end();
})).on('upgrade', phone.upgrade).listen(Number(process.env.PHONE_PORT || 8081), '0.0.0.0');
http.createServer(desk).listen(Number(process.env.DESK_PORT || 8080), '0.0.0.0', () => console.log('Red Phone is ready'));
