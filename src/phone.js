// The calling part: place a call, say some lines, ask one question, act on the
// answer. It is provider-neutral and has no knowledge of what the call is for.
//
//   const phone = createPhone({ provider, publicUrl, allowedNumbers });
//   phone.startCall({
//     to: '+91...', language: 'hi-IN',
//     steps: { say: [...], ask: '...', yes: [...], no: [...], unclear: '...', hints: ['words to listen for'] },
//     onResult: ({ answered, answer, seconds }) => {}
//   });
//
// A line is a string, or { audio: 'https://...' } for a recorded line.
// Instead of fixed `yes` and `no` lines a caller can pass `onReply`, which gets
// { answer, digits, speech } and returns { say, ask?, answer? }.

import { randomBytes } from 'node:crypto';
import { readAnswer } from './answer.js';
import { acceptWebSocket, createEar } from './ears.js';

const list = (value) => (value === undefined ? [] : Array.isArray(value) ? value : [value]);

export function createPhone({
  provider,
  publicUrl,
  allowedNumbers,
  transcribe, // optional: (wav, { language, machineSaid }) => { text, finished }
  ringSeconds = 40,
  maxSeconds = 180,
  maxTurns = 8,
  graceSeconds = 30,
  log = () => {}
}) {
  const allowed = new Set(allowedNumbers);
  const calls = new Map();

  function finish(call, patch = {}) {
    if (call.finished) return;
    call.finished = true;
    clearTimeout(call.timer);
    calls.delete(call.secret);
    call.stream?.destroySoon();
    const result = {
      answered: call.answered,
      answer: call.answer,
      seconds: patch.seconds ?? (call.answeredAt ? Math.round((Date.now() - call.answeredAt) / 1000) : 0),
      reason: patch.reason || ''
    };
    log('call ended', result);
    call.decide({ answer: call.answer, answered: call.answered, reason: result.reason });
    call.resolve(result);
    call.onResult?.(result);
  }

  function startCall({ to, language = 'en-IN', steps, onReply, onResult, onAnswered }) {
    if (!allowed.has(to)) throw new Error('This number is not on the allowed list');
    // The address of each call holds a fresh 192-bit secret, so only the phone
    // company, which was told the address, can report an answer.
    const secret = randomBytes(24).toString('hex');
    let resolve;
    let decide;
    const done = new Promise((r) => (resolve = r)); // the call is over
    const decided = new Promise((r) => (decide = r)); // the answer is known, often seconds earlier
    const call = {
      secret, language, steps, onReply, onResult, onAnswered, resolve, decide,
      answered: false, answer: 'none', turns: 0, silent: 0, finished: false,
      question: 0, listen: Boolean(transcribe)
    };
    calls.set(secret, call);
    // No news from the phone company also ends the call, without a yes.
    call.timer = setTimeout(() => finish(call, { reason: 'timeout' }), (ringSeconds + maxSeconds + graceSeconds) * 1000);
    call.timer.unref?.();

    const base = `${publicUrl.replace(/\/$/, '')}/phone/${secret}`;
    provider
      .dial({ to, ringSeconds, maxSeconds, urls: { answer: `${base}/answer`, ended: `${base}/ended` } })
      .then(({ id }) => { call.id = id; log('dialled', { id }); })
      .catch((error) => { log('dial failed', { message: error.message }); finish(call, { reason: 'dial_failed' }); });

    return { done, decided, cancel: () => finish(call, { reason: 'cancelled' }) };
  }

  async function reply(call, event) {
    const heard = { answer: readAnswer(event), digits: event.digits, speech: event.speech };
    log('heard', { answer: heard.answer, speech: heard.speech });
    if (call.onReply) return call.onReply(heard);
    if (heard.answer === 'yes' || heard.answer === 'no') {
      return { say: call.steps[heard.answer], answer: heard.answer };
    }
    return { say: [...list(call.steps.unclear), ...list(call.steps.ask)], ask: {} };
  }

  async function settle(call, event) {
    if (++call.turns > maxTurns) return { say: call.steps.giveUp };
    const next = await reply(call, event);
    if (next.answer && call.answer === 'none' && !call.finished) {
      call.answer = next.answer;
      call.decide({ answer: call.answer, answered: true, reason: '' });
    }
    return next;
  }

  // The ear heard a whole sentence: decide, then have the call fetch the next lines.
  async function onSpeech(call, question, { text, startedAt }) {
    if (call.finished || call.answer !== 'none' || question !== call.question) return;
    call.question++; // from here on a late key press or silence belongs to the past
    call.stream?.destroySoon();
    const early = startedAt < call.speaking && readAnswer({ speech: text }) === 'yes';
    // Words picked up while the machine is still talking may be its own echo.
    call.next = early ? { say: call.steps.ask, ask: {} } : await settle(call, { digits: '', speech: text });
    try {
      await provider.move(call.id, `${publicUrl.replace(/\/$/, '')}/phone/${call.secret}/next`);
    } catch (error) {
      log('move failed', { message: error.message });
    }
  }

  // Attach to the public server's 'upgrade' event to receive live audio.
  function upgrade(req, socket) {
    const match = /^\/phone\/([0-9a-f]{48})\/listen\/(\d+)$/.exec(req.url.split('?')[0]);
    const call = match && calls.get(match[1]);
    const question = Number(match?.[2]);
    if (!call || !transcribe || question !== call.question) return socket.destroy();
    call.stream?.destroySoon();
    call.stream = socket;
    const ear = (call.ear = createEar({
      transcribe: (wav) => transcribe(wav, { language: call.language, machineSaid: call.said }),
      onSpeech: (speech) => onSpeech(call, question, speech),
      onError: (error) => log('listening failed', { message: error.message })
    }));
    acceptWebSocket(req, socket, {
      onMessage(text) {
        try {
          const audio = provider.readAudio(text);
          if (audio) ear.push(audio);
        } catch (error) {
          log('bad audio message', { message: error.message });
        }
        if (question !== call.question || call.finished) socket.destroySoon();
      },
      onClose: () => ear.close()
    });
  }

  function render(call, { say, ask, wait }) {
    if (ask) {
      call.question++;
      call.stream?.destroySoon();
      call.ear = undefined;
      call.said = list(say).filter((item) => typeof item === 'string').join(' ');
      call.speaking = (call.said.length / 16) * 1000; // spoken in at least this many ms
    }
    const base = `${publicUrl.replace(/\/$/, '')}/phone/${call.secret}`;
    return provider.render(
      { lines: list(say), ask, wait, hangup: !ask && !wait },
      { language: call.language, hints: call.steps.hints, answerUrl: `${base}/reply`, silentUrl: `${base}/silent`,
        listenUrl: call.listen ? `${base.replace(/^http/, 'ws')}/listen/${call.question}` : undefined }
    );
  }

  // Returns true when the request was for the phone.
  async function handle(req, res) {
    const match = /^\/phone\/([0-9a-f]{48})\/(answer|reply|silent|next|ended)$/.exec(req.url.split('?')[0]);
    if (!match) return false;
    const call = calls.get(match[1]);
    if (!call || req.method !== 'POST') {
      res.writeHead(404).end();
      return true;
    }
    const event = provider.readEvent(new URLSearchParams(await readBody(req)));

    if (match[2] === 'ended') {
      finish(call, { seconds: event.seconds, reason: event.cause });
      res.writeHead(200).end();
      return true;
    }

    let next;
    if (event.callId) call.id = event.callId;
    if (match[2] === 'answer') {
      if (!call.answered) {
        call.answered = true;
        call.answeredAt = Date.now();
        call.onAnswered?.();
      }
      next = { say: [...list(call.steps.say), ...list(call.steps.ask)], ask: call.steps.ask ? {} : undefined };
    } else if (match[2] === 'next' && call.next) {
      next = call.next;
      call.next = undefined;
    } else if (call.answer !== 'none') {
      next = { say: [] }; // Already decided: a repeated request changes nothing.
    } else if (match[2] === 'reply') {
      call.question++;
      call.stream?.destroySoon();
      next = await settle(call, event);
    } else if (call.ear?.busy) {
      next = { wait: 3 }; // somebody is speaking, or we are still writing it down
    } else {
      // No audio reached us, so let the phone company do the listening.
      if (call.listen && !call.ear?.heardAudio) call.listen = false;
      next = ++call.silent < 2 ? { say: call.steps.ask, ask: {} } : { say: call.steps.giveUp };
    }
    const { type, body } = render(call, next);
    res.writeHead(200, { 'content-type': type }).end(body);
    return true;
  }

  return { startCall, handle, upgrade, liveCalls: () => calls.size };
}

export async function readBody(req, limit = 100_000) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > limit) throw new Error('Request too large');
  }
  return body;
}
