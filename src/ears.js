// Listens to the caller through the phone company's live audio stream and lets
// a model write down what was said. Phone companies' own speech recognition
// often misses accents, and a missed "no" is the last thing we want.

import { createHash } from 'node:crypto';

// The receiving half of a WebSocket (RFC 6455): enough for small text messages.
export function acceptWebSocket(req, socket, { onMessage, onClose = () => {}, limit = 1_000_000 }) {
  const key = req.headers['sec-websocket-key'];
  if (!key) return socket.destroy();
  const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);

  let buffer = Buffer.alloc(0);
  let message = [];
  let size = 0;
  socket.on('error', () => socket.destroy());
  socket.on('close', onClose);
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const final = buffer[0] & 0x80;
      const opcode = buffer[0] & 0x0f;
      let length = buffer[1] & 0x7f;
      let at = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        at = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        at = 10;
      }
      // Clients must mask what they send.
      if (!(buffer[1] & 0x80) || size + length > limit) return socket.destroy();
      if (buffer.length < at + 4 + length) return;
      const mask = buffer.subarray(at, at + 4);
      const data = Buffer.from(buffer.subarray(at + 4, at + 4 + length));
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
      buffer = buffer.subarray(at + 4 + length);
      if (opcode === 8) { socket.end(Buffer.from([0x88, 0])); return socket.destroySoon(); }
      if (opcode === 9) socket.write(Buffer.concat([Buffer.from([0x8a, data.length]), data]));
      if (opcode > 2) continue;
      message.push(data);
      size += data.length;
      if (!final) continue;
      const text = Buffer.concat(message).toString('utf8');
      message = [];
      size = 0;
      onMessage(text);
    }
  });
}

const MULAW = Int16Array.from({ length: 256 }, (_, byte) => {
  const b = ~byte & 0xff;
  const value = (((b & 0x0f) << 3) + 0x84 << ((b & 0x70) >> 4)) - 0x84;
  return b & 0x80 ? -value : value;
});

const RATE = 8000;
const FRAME = 160; // 20 ms

export function toWav(mulaw) {
  const wav = Buffer.alloc(44 + mulaw.length * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + mulaw.length * 2, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(RATE, 24);
  wav.writeUInt32LE(RATE * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(mulaw.length * 2, 40);
  for (let i = 0; i < mulaw.length; i++) wav.writeInt16LE(MULAW[mulaw[i]], 44 + i * 2);
  return wav;
}

// Collects 8 kHz mu-law audio and calls `onSpeech` once somebody has spoken a
// whole sentence. Time is counted in audio received, not by the clock.
//   transcribe(wav) resolves to { text, finished }
export function createEar({ transcribe, onSpeech, onError = () => {}, pauseMs = 1200, patienceMs = 3500, longestMs = 25_000 }) {
  let rest = Buffer.alloc(0);
  let frames = [];
  let noise = 100;
  let start = -1; // frame where the sentence began
  let last = -1; // last frame with a voice in it
  let voiced = 0;
  let asked = -1; // value of `last` when we last asked the model
  let working = false;
  let closed = false;
  const ms = (n) => (n * FRAME * 1000) / RATE;

  async function ask(final) {
    working = true;
    asked = last;
    const from = Math.max(0, start - 20);
    const startedAt = ms(start);
    try {
      const { text, finished } = await transcribe(toWav(Buffer.concat(frames.slice(from))));
      if (closed) return;
      if (!text) {
        // A cough, or the machine's own voice coming back.
        if (asked === last) start = -1;
      } else if (last === asked && (finished || final || ms(frames.length - last) >= patienceMs)) {
        closed = true;
        onSpeech({ text, startedAt });
      } else if (last === asked) {
        waiting = { text, startedAt };
      }
    } catch (error) {
      if (!closed) onError(error);
      start = -1;
    } finally {
      working = false;
    }
  }
  let waiting = null; // an unfinished sentence that may still go on

  function hear(frame) {
    frames.push(frame);
    let sum = 0;
    for (const byte of frame) sum += MULAW[byte] ** 2;
    const loud = Math.sqrt(sum / frame.length);
    const now = frames.length - 1;
    if (loud > Math.max(350, noise * 3)) {
      voiced = now - last > 10 ? 1 : voiced + 1;
      last = now;
      waiting = null;
      if (start < 0 && voiced >= 8) start = now - 12;
    } else {
      noise = Math.min(400, noise * 0.98 + loud * 0.02);
    }
    if (start < 0 || working) return;
    const quiet = ms(now - last);
    if (waiting && quiet >= patienceMs) {
      closed = true;
      onSpeech(waiting);
    } else if (quiet >= pauseMs && asked !== last) ask(false);
    else if (ms(now - start) >= longestMs) ask(true);
  }

  return {
    get busy() { return !closed && (start >= 0 || working); },
    get heardAudio() { return frames.length > 0; },
    push(mulaw) {
      rest = Buffer.concat([rest, mulaw]);
      while (!closed && rest.length >= FRAME) {
        hear(rest.subarray(0, FRAME));
        rest = rest.subarray(FRAME);
      }
    },
    close() { closed = true; }
  };
}

// Gemini as the transcriber, through the same Sprites connector as the agent.
export function geminiEars({ gateway, model, fetchImpl = fetch }) {
  return async (wav, { language = 'en-IN', machineSaid = '' } = {}) => {
    const response = await fetchImpl(`${gateway.replace(/\/$/, '')}/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [
          { text: 'This is one side of a phone call. Write down exactly what the person says, word for word, in the language they use ' +
            `(probably ${language}). Never guess, complete or translate. Leave out hesitations and any computer voice in the background. ` +
            (machineSaid ? `The computer voice has just said: "${machineSaid}" Echoes of that are not the person. ` : '') +
            'If no person says any words, text is empty. finished is false only if the sentence clearly breaks off in the middle.' },
          { inlineData: { mimeType: 'audio/wav', data: wav.toString('base64') } }
        ] }],
        generationConfig: {
          temperature: 0,
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'object',
            properties: { text: { type: 'string' }, finished: { type: 'boolean' } },
            required: ['text', 'finished']
          }
        }
      }),
      signal: AbortSignal.timeout(12_000)
    });
    const body = await response.text();
    if (!response.ok) throw new Error(`Listening failed (${response.status}): ${body.slice(0, 200)}`);
    const parts = JSON.parse(body).candidates?.[0]?.content?.parts ?? [];
    const { text, finished } = JSON.parse(parts.filter((p) => !p.thought).map((p) => p.text ?? '').join(''));
    return { text: String(text).trim(), finished: finished !== false };
  };
}
