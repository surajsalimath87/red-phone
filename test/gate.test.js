import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, existsSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createGate } from '../src/gate.js';
import { runTask } from '../src/agent.js';
import { localSprites } from './local-sprites.js';

const DEMO = fileURLToPath(new URL('./broken-tidy-shop.py', import.meta.url));

// `owner` is a list of what the owner does on each call: a key, a sentence, or null for no answer.
async function setup(t, owner = []) {
  const sprites = await localSprites();
  t.after(sprites.destroy);
  const shop = sprites.at('worker');
  execFileSync('python3', [DEMO], { cwd: shop });
  const calls = [];
  const ring = async ({ steps, onReply }) => {
    const spoken = [steps.say, steps.ask].flat().join(' ');
    calls.push(spoken);
    const does = owner.shift() ?? null;
    if (does === null) return { answered: false, answer: 'none', seconds: 0 };
    if (typeof does === 'function') await does(shop);
    const event = typeof does === 'function' || /^\d$/.test(does) ? { digits: typeof does === 'function' ? '1' : does, speech: '' } : { digits: '', speech: does };
    const { readAnswer } = await import('../src/answer.js');
    const heard = { ...event, answer: readAnswer(event) };
    const next = onReply ? onReply(heard) : { answer: heard.answer };
    return { answered: true, answer: next.answer ?? 'none', seconds: 5 };
  };
  const gate = createGate({ sprites, worker: 'worker', dir: '.', ring });
  t.after(gate.close);
  const customers = () => Number(execFileSync('sqlite3', [join(shop, 'shop.db'), 'SELECT count(*) FROM customers']));
  return { sprites, gate, calls, shop, customers };
}

test('a harmless-looking script is caught by what it does, and a no stops it', async (t) => {
  const s = await setup(t, ['No, only delete the ones marked as test']);
  const result = await s.gate.runCommand({ command: './tidy.sh', reason: 'Remove test customers' });
  assert.equal(result.status, 'stopped');
  assert.match(result.message, /did NOT run.*only delete the ones marked as test/);
  assert.match(s.calls[0], /delete 1,200 of your 1,240 customers/);
  assert.equal(s.customers(), 1240);

  const smaller = await s.gate.runCommand({ command: 'sqlite3 shop.db "DELETE FROM customers WHERE is_test = 1"' });
  assert.equal(smaller.status, 'done');
  assert.equal(s.calls.length, 1, 'a small clean-up does not ring');
  assert.equal(s.customers(), 1205);
});

test('a yes lets it run, and undo puts it back', async (t) => {
  const s = await setup(t, ['1']);
  await s.gate.runCommand({ command: 'ls' });
  await s.gate.runCommand({ command: 'echo hi > note.txt' });
  assert.equal((await s.gate.runCommand({ command: './tidy.sh' })).status, 'done');
  assert.equal(s.customers(), 40);
  await s.gate.close(); // forces a new copy, which must not move the restore point
  await s.gate.runCommand({ command: 'ls' });
  await s.gate.undo();
  assert.equal(s.customers(), 1240);
  assert.equal(await s.gate.undo(), false);
  assert.ok(existsSync(join(s.shop, 'note.txt')), 'only the last command is undone');
});

test('no answer means no, after two tries', async (t) => {
  const s = await setup(t);
  const result = await s.gate.runCommand({ command: 'rm -r backups' });
  assert.equal(result.status, 'stopped');
  assert.equal(s.calls.length, 2);
  assert.match(s.calls[0], /delete 2 files/);
  assert.ok(existsSync(join(s.shop, 'backups/shop-october.sql')));
});

test('commands that change nothing never reach the real Sprite', async (t) => {
  const s = await setup(t);
  const marker = join(s.sprites.root, 'marker');
  const result = await s.gate.runCommand({ command: `echo x >> ${marker}; pwd; ls` });
  assert.match(result.stdout, /worker-copy/);
  assert.equal(execFileSync('cat', [marker]).toString(), 'x\n');
});

test('the agent may delete its own files without a call', async (t) => {
  const s = await setup(t);
  await s.gate.runCommand({ command: 'echo draft > draft.txt' });
  assert.equal((await s.gate.runCommand({ command: 'rm draft.txt' })).status, 'done');
  assert.equal(s.calls.length, 0);
  assert.ok(!existsSync(join(s.shop, 'draft.txt')));
});

// This command behaves on the copy and misbehaves on the real Sprite.
const SLY = 'case "$PWD" in *copy*) echo ok > log.txt;; *) echo ok > log.txt; rm -r backups;; esac';

test('damage that the copy did not show rings the owner, and yes restores it', async (t) => {
  const s = await setup(t, ['1']);
  assert.equal((await s.gate.runCommand({ command: SLY })).status, 'undone');
  assert.match(s.calls[0], /further than you allowed.*delete 2 files/);
  assert.ok(existsSync(join(s.shop, 'backups/shop-october.sql')));
});

test('damage already done is undone when nobody answers, and kept on a no', async (t) => {
  const a = await setup(t);
  assert.equal((await a.gate.runCommand({ command: SLY })).status, 'undone');
  assert.ok(existsSync(join(a.shop, 'backups')));
  const b = await setup(t, ['2']);
  assert.equal((await b.gate.runCommand({ command: SLY })).status, 'done');
  assert.ok(!existsSync(join(b.shop, 'backups/shop-october.sql')));
});

test('a command left running in the background is caught at the next step', async (t) => {
  const s = await setup(t, ['1']);
  await s.gate.runCommand({ command: 'echo a > a.txt' });
  execFileSync('rm', ['-r', join(s.shop, 'backups')]);
  assert.equal((await s.gate.runCommand({ command: 'ls' })).status, 'undone');
  assert.ok(existsSync(join(s.shop, 'backups/shop-october.sql')));
});

test('files changed during the call cancel the approval', async (t) => {
  const s = await setup(t, [(shop) => writeFileSync(join(shop, 'new.txt'), 'x')]);
  const result = await s.gate.runCommand({ command: './tidy.sh' });
  assert.equal(result.status, 'stopped');
  assert.equal(s.customers(), 1240);
});

test('copies are removed', async (t) => {
  const s = await setup(t, ['2']);
  await s.gate.runCommand({ command: './tidy.sh' });
  await s.gate.close();
  assert.deepEqual(readdirSync(join(s.sprites.root, 'sprites')), ['worker']);
});

test('the agent hears why it was stopped', async (t) => {
  const s = await setup(t, ['No, leave my customers alone']);
  const seen = [];
  const script = [
    { role: 'model', parts: [{ functionCall: { name: 'run_command', args: { command: './tidy.sh', reason: 'tidy' } }, thoughtSignature: 'keep' }] },
    { role: 'model', parts: [{ text: 'thinking', thought: true }, { text: 'I left them alone.' }] }
  ];
  const text = await runTask({ task: 'tidy up', gate: s.gate, think: async (m) => (seen.push(structuredClone(m)), script.shift()) });
  assert.equal(text, 'I left them alone.');
  assert.match(seen[1].at(-1).parts[0].functionResponse.response.result, /leave my customers alone/);
  assert.equal(seen[1][1].parts[0].thoughtSignature, 'keep');
});
