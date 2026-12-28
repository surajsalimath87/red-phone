const $ = (id) => document.getElementById(id);
const NS = 'http://www.w3.org/2000/svg';
for (let i = 0; i < 10; i++) {
  const angle = (-60 + i * 30) * Math.PI / 180;
  const hole = document.createElementNS(NS, 'circle');
  hole.setAttribute('cx', 160 + 29 * Math.cos(angle));
  hole.setAttribute('cy', 174 + 29 * Math.sin(angle));
  hole.setAttribute('r', 5.5);
  $('holes').append(hole);
}

function scene(mode, headline, detail) {
  document.body.className = mode;
  $('headline').textContent = headline;
  $('detail').textContent = detail;
}

function add(event, text, { kind = '', more, code } = {}) {
  const item = document.createElement('li');
  item.className = kind;
  const time = document.createElement('time');
  time.textContent = new Date(event.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  item.append(time);
  for (const [value, tag] of [[text, 'p'], [code, 'code'], [more, 'p']]) {
    if (!value) continue;
    const line = document.createElement(tag);
    line.textContent = value;
    item.append(line);
  }
  $('log').prepend(item);
}

const capital = (s) => s[0].toUpperCase() + s.slice(1);
const show = {
  task: (e) => { $('log').replaceChildren(); add(e, 'You asked', { more: e.text }); },
  command: (e) => { add(e, e.reason || 'The agent wants to run', { code: e.command }); scene('', 'Trying it on a copy', 'The real one is not touched.'); },
  rehearsed: (e) => {
    if (e.harm.length) add(e, `On the copy it would ${e.harm.join(', and ')}`, { kind: 'alarm' });
    else add(e, e.changed ? 'On the copy: a small change, no harm' : 'On the copy: nothing changed', { kind: 'quiet' });
  },
  ringing: (e) => { scene('ringing', 'Your phone is ringing', capital(e.text)); add(e, e.attempt > 1 ? 'Calling you again' : 'Calling you', { kind: 'alarm' }); },
  'picked-up': () => scene('talking', 'You are on the line', 'Press 1 to allow, 2 to stop, or say what you want.'),
  heard: (e) => add(e, `You said: “${e.speech}”`),
  'call-ended': (e) => {
    const text = { yes: 'You said yes', no: 'You said no', none: e.answered ? 'You gave no answer' : 'You did not pick up' }[e.answer];
    scene('', text, '');
    add(e, text, { kind: e.answer === 'yes' ? 'good' : 'alarm', more: e.reason === 'dial_failed' ? 'The phone company did not take the call.' : '' });
  },
  stopped: (e) => { scene('', 'Stopped', 'Nothing was changed.'); add(e, 'Stopped. Nothing was changed.', { kind: 'good' }); },
  checkpoint: (e) => add(e, 'Restore point saved', { kind: 'quiet' }),
  ran: (e) => add(e, 'Ran for real', { more: e.code ? `It ended with code ${e.code}` : '' }),
  restoring: () => scene('', 'Putting it back', 'Going back to the last restore point.'),
  restored: (e) => { scene('', 'All back', 'The last change is undone.'); add(e, 'Everything was put back', { kind: 'good' }); },
  agent: (e) => add(e, e.text),
  note: (e) => add(e, e.text, { kind: 'quiet' }),
  error: (e) => add(e, 'Something failed', { kind: 'alarm', more: e.text }),
  finished: (e) => { scene('', 'Job done', 'All quiet again.'); add(e, 'The agent says', { more: e.text }); },
  busy: (e) => { $('send').disabled = $('undo').disabled = e.busy; }
};

let last = -1;
new EventSource('/events').onmessage = ({ data }) => {
  const event = JSON.parse(data);
  if (event.id <= last && event.id !== 0) return;
  last = event.id;
  show[event.type]?.(event);
};

const post = (path, body) =>
  fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
$('job').addEventListener('submit', (e) => { e.preventDefault(); post('/task', { task: $('task').value }); });
$('undo').addEventListener('click', () => post('/undo', {}));
