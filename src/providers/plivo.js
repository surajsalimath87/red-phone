// Plivo, reached through a Sprites connector. `gateway` is the connector's
// gateway_base_url, so no Plivo key exists in this process.

const escapeXml = (s) =>
  String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]);

const VOICES = { 'en-IN': 'Polly.Aditi', 'hi-IN': 'Polly.Aditi', 'en-US': 'Polly.Joanna' };

function line(item, language) {
  if (item && typeof item === 'object' && item.audio) return `<Play>${escapeXml(item.audio)}</Play>`;
  const voice = VOICES[language];
  if (!voice) throw new Error(`No built-in voice for ${language}: pass { audio: url } lines instead`);
  return `<Speak voice="${voice}" language="${language}">${escapeXml(item)}</Speak>`;
}

export function plivo({ gateway, from, fetchImpl = fetch }) {
  return {
    name: 'plivo',

    async dial({ to, urls, ringSeconds, maxSeconds }) {
      const response = await fetchImpl(`${gateway.replace(/\/$/, '')}/Call/`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          from: from.replace('+', ''),
          to: to.replace('+', ''),
          answer_url: urls.answer,
          answer_method: 'POST',
          hangup_url: urls.ended,
          hangup_method: 'POST',
          ring_timeout: ringSeconds,
          time_limit: maxSeconds
        }),
        signal: AbortSignal.timeout(20_000)
      });
      const text = await response.text();
      if (!response.ok) throw new Error(`Plivo refused the call (${response.status}): ${text.slice(0, 300)}`);
      return { id: JSON.parse(text).request_uuid };
    },

    // Makes a live call fetch its next lines from `url` right away.
    async move(callId, url) {
      const response = await fetchImpl(`${gateway.replace(/\/$/, '')}/Call/${encodeURIComponent(callId)}/`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ legs: 'aleg', aleg_url: url, aleg_method: 'POST' }),
        signal: AbortSignal.timeout(10_000)
      });
      if (!response.ok) throw new Error(`Plivo could not move the call (${response.status}): ${(await response.text()).slice(0, 300)}`);
    },

    // One message of the live audio stream: mu-law bytes, or null.
    readAudio(text) {
      const { event, media } = JSON.parse(text);
      return event === 'media' && media?.payload ? Buffer.from(media.payload, 'base64') : null;
    },

    // What the phone company posts to us, in one common shape.
    readEvent(form) {
      return {
        callId: form.get('CallUUID') || '',
        digits: form.get('Digits') || '',
        speech: form.get('Speech') || '',
        cause: form.get('HangupCauseName') || form.get('HangupCause') || '',
        seconds: Number(form.get('Duration') || 0)
      };
    },

    render({ lines, ask, wait, hangup }, { language, answerUrl, silentUrl, listenUrl, hints = [] }) {
      const spoken = lines.map((item) => line(item, language)).join('');
      const again = `<Redirect method="POST">${escapeXml(silentUrl)}</Redirect>`;
      // With a stream of our own, Plivo only has to listen for keys.
      const stream = ask && listenUrl
        ? `<Stream bidirectional="false" audioTrack="inbound" keepCallAlive="false" contentType="audio/x-mulaw;rate=8000">${escapeXml(listenUrl)}</Stream>`
        : '';
      const body = wait ? `<Wait length="${wait}"/>${again}` : ask
        ? `${stream}<GetInput${hints.length ? ` hints="${escapeXml(hints.join(','))}"` : ''} action="${escapeXml(answerUrl)}" method="POST" inputType="${stream ? 'dtmf' : 'dtmf speech'}" ` +
          `numDigits="1" language="${language}" executionTimeout="20" speechEndTimeout="3">${spoken}</GetInput>${again}`
        : spoken;
      return {
        type: 'text/xml; charset=utf-8',
        body: `<?xml version="1.0" encoding="UTF-8"?><Response>${body}${hangup ? '<Hangup/>' : ''}</Response>`
      };
    }
  };
}
