import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createPhone } from '../src/phone.js';
import { plivo } from '../src/providers/plivo.js';
import { readAnswer } from '../src/answer.js';

const ME = '+15550100001';

// Stands in for Plivo behind the connector: records the dial request.
async function setup(options = {}) {
  const dials = [];
  let phone;
  const server = http.createServer(async (req, res) => {
    if (!(await phone.handle(req, res))) res.writeHead(404).end();
  });
  server.on('upgrade', (req, socket) => phone.upgrade(req, socket));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const publicUrl = `http://127.0.0.1:${server.address().port}`;
  const provider = plivo({
    gateway: 'http://gateway.test/plivo', from: '+15550100002',
    fetchImpl: async (url, init) => {
      dials.push({ url, body: JSON.parse(init.body), headers: init.headers });
      return options.refuse ? new Response('no credit', { status: 402 }) : Response.json({ request_uuid: 'u1' });
    }
  });
  phone = createPhone({ provider, publicUrl, allowedNumbers: [ME], ...options });
  const post = async (url, form = {}) => {
    const r = await fetch(url, { method: 'POST', body: new URLSearchParams(form) });
    return { status: r.status, xml: await r.text() };
  };
  return { phone, dials, post, close: () => server.close() };
}
const steps = { say: ['Hello <you> & me'], ask: 'Press 1 or 2', hints: ['test', 'a "b"'], yes: ['Great'], no: ['Stopped'], unclear: 'Sorry', giveUp: 'Bye' };
const action = (xml) => /action="([^"]+)"/.exec(xml)[1];
const redirect = (xml) => /<Redirect[^>]*>([^<]+)</.exec(xml)[1];

test('a yes on the keypad', async (t) => {
  const s = await setup(); t.after(s.close);
  let reported;
  const call = s.phone.startCall({ to: ME, steps, onResult: (r) => (reported = r) });
  await new Promise((r) => setTimeout(r, 5));
  const { body, headers, url } = s.dials[0];
  assert.equal(url, 'http://gateway.test/plivo/Call/');
  assert.equal(headers.authorization, undefined);
  const first = await s.post(body.answer_url);
  assert.match(first.xml, /hints="test,a &quot;b&quot;"/);
  assert.match(first.xml, /Hello &lt;you&gt; &amp; me/);
  const second = await s.post(action(first.xml), { Digits: '1' });
  assert.equal((await call.decided).answer, 'yes', 'known before the call ends');
  assert.match(second.xml, /Great.*<Hangup\/>/);
  await s.post(body.hangup_url, { Duration: '12' });
  const result = await call.done;
  assert.deepEqual(result, { answered: true, answer: 'yes', seconds: 12, reason: '' });
  assert.deepEqual(reported, result);
  assert.equal((await s.post(body.answer_url)).status, 404, 'the address dies with the call');
});

test('a decision cannot be changed by a repeated request', async (t) => {
  const s = await setup(); t.after(s.close);
  const call = s.phone.startCall({ to: ME, steps });
  await new Promise((r) => setTimeout(r, 5));
  const first = await s.post(s.dials[0].body.answer_url);
  await s.post(action(first.xml), { Speech: 'No, stop.' });
  await s.post(action(first.xml), { Digits: '1' });
  await s.post(s.dials[0].body.hangup_url);
  assert.equal((await call.done).answer, 'no');
});

test('silence is never a yes', async (t) => {
  const s = await setup(); t.after(s.close);
  const call = s.phone.startCall({ to: ME, steps });
  await new Promise((r) => setTimeout(r, 5));
  const first = await s.post(s.dials[0].body.answer_url);
  const again = await s.post(redirect(first.xml));
  assert.match(again.xml, /Press 1 or 2/);
  assert.match((await s.post(redirect(again.xml))).xml, /Bye.*<Hangup\/>/);
  await s.post(s.dials[0].body.hangup_url);
  assert.deepEqual(await call.done, { answered: true, answer: 'none', seconds: 0, reason: '' });
});

test('not answered, refused by the carrier, and no news at all', async (t) => {
  const s = await setup(); t.after(s.close);
  const missed = s.phone.startCall({ to: ME, steps });
  await new Promise((r) => setTimeout(r, 5));
  await s.post(s.dials[0].body.hangup_url, { HangupCauseName: 'No Answer' });
  assert.deepEqual(await missed.done, { answered: false, answer: 'none', seconds: 0, reason: 'No Answer' });

  const r = await setup({ refuse: true }); t.after(r.close);
  assert.equal((await r.phone.startCall({ to: ME, steps }).done).reason, 'dial_failed');

  const q = await setup({ ringSeconds: 0.01, maxSeconds: 0.01, graceSeconds: 0.01 }); t.after(q.close);
  const keepAlive = setTimeout(() => {}, 1000);
  assert.equal((await q.phone.startCall({ to: ME, steps }).done).reason, 'timeout');
  clearTimeout(keepAlive);
});

test('only allowed numbers can be called', async (t) => {
  const s = await setup(); t.after(s.close);
  assert.throws(() => s.phone.startCall({ to: '+15550100003', steps }), /allowed list/);
  assert.equal(s.dials.length, 0);
});

test('recorded lines are played, and a language without a voice needs them', async (t) => {
  const s = await setup(); t.after(s.close);
  s.phone.startCall({ to: ME, language: 'te-IN', steps: { say: [{ audio: 'https://x.test/a.mp3?b=1&c=2' }] } });
  await new Promise((r) => setTimeout(r, 5));
  assert.match((await s.post(s.dials[0].body.answer_url)).xml, /<Play>https:\/\/x.test\/a.mp3\?b=1&amp;c=2<\/Play><Hangup\/>/);
});

test('what counts as yes', () => {
  for (const speech of ['Yes.', 'yes yes', 'Go ahead!', 'हाँ', 'जी हां', 'అవును']) assert.equal(readAnswer({ speech }), 'yes', speech);
  for (const speech of ['No', "yes, no, don't", 'do not go ahead', 'नहीं', 'వద్దు']) assert.equal(readAnswer({ speech }), 'no', speech);
  for (const speech of ['yes but only the old ones', 'what does it delete', 'yesterday']) assert.equal(readAnswer({ speech }), 'other', speech);
  assert.equal(readAnswer({ digits: '3', speech: 'yes' }), 'other');
  assert.equal(readAnswer({}), 'none');
});

// 8 kHz mu-law: a tone counts as a voice, 0xff is silence.
const tone = (ms) => Buffer.from(Array.from({ length: ms * 8 }, (_, i) => (i % 16 < 8 ? 0x10 : 0x90)));
const hush = (ms) => Buffer.alloc(ms * 8, 0xff);
const streamOf = (xml) => /<Stream[^>]*>([^<]+)</.exec(xml)?.[1];
const until = async (check) => { for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(check()); };
async function speak(url, ...audio) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('refused')); });
  ws.send(JSON.stringify({ event: 'start' }));
  for (const part of audio) ws.send(JSON.stringify({ event: 'media', media: { track: 'inbound', payload: part.toString('base64') } }));
  return ws;
}
async function listening(t, transcribe) {
  const s = await setup({ transcribe }); t.after(s.close);
  const heard = [];
  const call = s.phone.startCall({ to: ME, steps: { ...steps, say: [] }, onReply: (r) => {
    heard.push(r);
    return { say: 'Got it', answer: r.answer === 'yes' ? 'yes' : 'no' };
  } });
  await new Promise((r) => setTimeout(r, 5));
  const first = await s.post(s.dials[0].body.answer_url, { CallUUID: 'c1' });
  return { ...s, call, heard, first };
}

test('a spoken sentence is written down by our own listener', async (t) => {
  const texts = [{ text: 'No, only delete the ones', finished: false }, { text: 'No, only delete the ones who never ordered.', finished: true }];
  const wavs = [];
  const s = await listening(t, async (wav) => (wavs.push(wav), texts.shift()));
  assert.match(s.first.xml, /inputType="dtmf"/);
  const ws = await speak(streamOf(s.first.xml), hush(3000), tone(1000), hush(1500));
  await until(() => wavs.length === 1);
  assert.equal(s.heard.length, 0, 'the sentence was not finished, so it waits');
  ws.send(JSON.stringify({ event: 'media', media: { payload: Buffer.concat([tone(800), hush(1500)]).toString('base64') } }));
  assert.equal((await s.call.decided).answer, 'no');
  assert.equal(s.heard[0].speech, 'No, only delete the ones who never ordered.');
  assert.equal(wavs[0].toString('latin1', 0, 4), 'RIFF');
  await until(() => s.dials.length === 2);
  assert.equal(s.dials[1].url, 'http://gateway.test/plivo/Call/c1/');
  assert.match((await s.post(s.dials[1].body.aleg_url)).xml, /Got it.*<Hangup\/>/);
});

test('a yes heard while the question is still being read is asked again', async (t) => {
  const s = await listening(t, async () => ({ text: 'Yes.', finished: true }));
  await speak(streamOf(s.first.xml), tone(500), hush(1500));
  await until(() => s.dials.length === 2);
  assert.equal(s.heard.length, 0);
  const again = await s.post(s.dials[1].body.aleg_url);
  assert.match(again.xml, /Press 1 or 2/);
  await assert.rejects(speak(streamOf(s.first.xml)), /refused/, 'the old stream address is closed');
  await speak(streamOf(again.xml), hush(3000), tone(500), hush(1500));
  assert.equal((await s.call.decided).answer, 'yes');
});

test('without an audio stream the phone company listens', async (t) => {
  const s = await listening(t, async () => assert.fail('nothing to hear'));
  const second = await s.post(redirect(s.first.xml));
  assert.match(second.xml, /inputType="dtmf speech"/);
  assert.equal(streamOf(second.xml), undefined);
});

test('a key still works while our listener is on', async (t) => {
  const s = await listening(t, async () => ({ text: '', finished: true }));
  await speak(streamOf(s.first.xml), hush(500));
  await s.post(action(s.first.xml), { Digits: '1' });
  assert.equal((await s.call.decided).answer, 'yes');
});
