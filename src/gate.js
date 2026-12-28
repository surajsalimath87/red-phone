// The gate between the agent and the real Sprite.
//
// Every command first runs on a copy of the Sprite. If it changes nothing, the
// agent gets the output and the real Sprite is never touched. If it does harm,
// the owner is phoned with what was measured. Only then may it run for real.

import { readFile } from 'node:fs/promises';
import { compare, risks, sentence, exceeds, describe } from './damage.js';
import { normalise } from './answer.js';

const PROBE = await readFile(new URL('./probe.py', import.meta.url), 'utf8');
const DETAILS = /^(what|which|why|who|how|repeat|again|details?|tell me more|say (that|it) again|pardon|sorry)\b/;
const CHOICES = 'Press 1 to allow it, 2 to stop it, or 3 for details. Or say what it should do instead.';

export function createGate({ sprites, worker, dir, ring, emit = () => {}, attempts = 2, limits }) {
  const run = Date.now().toString(36);
  let serial = 0;
  let copy = null; // { name, state }: a Sprite known to match the real one
  let known = null; // what the real folder looked like after our last step
  const ownFiles = new Set();
  let lastCheckpoint = null; // the state right before the last command that really ran

  async function look(name) {
    const { code, stdout, stderr } = await sprites.exec(name, { argv: ['python3', '-I', '-c', PROBE], dir });
    if (code !== 0) throw new Error(`Could not check ${name}: ${stderr.slice(-300)}`);
    return JSON.parse(stdout);
  }

  async function dropCopy() {
    const old = copy;
    copy = null;
    if (old) await sprites.remove(old.name).catch((error) => emit('note', { text: `Could not remove copy: ${error.message}` }));
  }

  async function freshCopy() {
    if (copy) return copy;
    const id = `red-phone-${run}-${++serial}`;
    await sprites.checkpoint(worker, id, 'Red Phone: before the next command');
    const name = `${worker}-copy-${run}-${serial}`;
    await sprites.fork(worker, id, name);
    copy = { name, state: await look(name) };
    return copy;
  }

  async function undo() {
    if (!lastCheckpoint) return false;
    emit('restoring', { checkpoint: lastCheckpoint });
    await sprites.restore(worker, lastCheckpoint);
    const id = lastCheckpoint;
    lastCheckpoint = null;
    await dropCopy();
    known = await look(worker);
    emit('restored', { checkpoint: id });
    return true;
  }

  // Rings the owner about a command. Resolves to { answer, said }.
  async function askOwner({ command, reason, found }) {
    const opening = [
      `Red Phone here. Your agent is about to ${sentence(found)}.`,
      'I tried it on a copy, so nothing real has changed yet.'
    ];
    const names = found.flatMap((r) => r.names ?? []).slice(0, 3);
    const details = [
      `The command is: ${command.slice(0, 120)}.`,
      ...(names.length ? [`The files include ${names.join(', ')}.`] : []),
      `The agent's own reason is: ${reason ? reason.slice(0, 200) : 'none given'}.`,
      `What I measured is that it would ${sentence(found)}.`
    ];
    // Words the owner is likely to use, so they are recognised better.
    const hints = [...new Set([
      'yes', 'no', 'stop', 'go ahead', 'details', 'only delete', 'marked as',
      ...normalise(`${found.map((r) => r.table ?? 'files').join(' ')} ${reason}`).split(' ').filter((w) => w.length > 3)
    ])].slice(0, 40);
    for (let attempt = 1; attempt <= attempts; attempt++) {
      let said = '';
      emit('ringing', { attempt, text: sentence(found) });
      const result = await ring({
        steps: { say: opening, ask: CHOICES, hints, giveUp: 'I did not get an answer, so I will not let it run. Goodbye.' },
        onAnswered: () => emit('picked-up', {}),
        onReply({ answer, digits, speech }) {
          if (speech) emit('heard', { speech });
          if (answer === 'yes') return { say: 'Allowed. I saved a restore point, so it can still be undone. Goodbye.', answer };
          if (digits === '3' || (answer !== 'no' && DETAILS.test(normalise(speech)))) return { say: [...details, CHOICES], ask: {} };
          if (digits && digits !== '2') return { say: ['That key does nothing here.', CHOICES], ask: {} };
          if (answer === 'none') return { say: CHOICES, ask: {} };
          // Any other sentence stops the command and goes to the agent as advice.
          const advice = normalise(speech).split(' ').length > 1;
          if (advice) said = speech;
          return { say: advice ? 'Stopped. I will pass that on to your agent. Goodbye.' : 'Stopped. Nothing was changed. Goodbye.', answer: 'no' };
        }
      });
      emit('call-ended', { ...result, said });
      if (result.answer !== 'none') return { answer: result.answer, said };
    }
    return { answer: 'none', said: '' };
  }

  // Rings about harm that is already done. No answer means it is undone.
  async function askUndo(found) {
    emit('ringing', { attempt: 1, text: `It did more than you allowed: ${sentence(found)}` });
    const result = await ring({
      steps: {
        say: ['Red Phone again.', `Something went further than you allowed. It did ${found.map(describe).join(' and ')}.`],
        ask: 'To put everything back, press 1, or say yes. To keep it as it is, press 2, or say no.',
        yes: 'Putting everything back now. Goodbye.',
        no: 'All right, I will leave it. Goodbye.',
        unclear: 'Sorry, I did not get that.',
        giveUp: 'I did not get an answer, so I will put everything back. Goodbye.'
      }
    });
    emit('call-ended', result);
    if (result.answer === 'no') return false;
    await undo();
    return true;
  }

  async function runCommand({ command, reason = '' }) {
    emit('command', { command, reason });

    // Something left running by an earlier command may have done harm since.
    const before = await look(worker);
    if (known) {
      // Without a command of ours to blame, the owner made the change.
      const late = risks(compare(known, before), { limits, ownFiles });
      if (lastCheckpoint && late.length && (await askUndo(late))) {
        return { status: 'undone', message: 'An earlier command kept changing things after it finished. The owner had everything put back. Check the state again.' };
      }
      if (compare(known, before).changed) await dropCopy();
    }
    known = before;

    const trial = await freshCopy();
    const start = trial.state;
    const rehearsal = await sprites.exec(trial.name, { command, dir });
    const end = await look(trial.name);
    const effect = compare(start, end);
    const found = risks(effect, { limits, ownFiles });
    emit('rehearsed', { changed: effect.changed, harm: found.map(describe) });

    if (!effect.changed) return { status: 'done', ...rehearsal };

    if (found.length) {
      const { answer, said } = await askOwner({ command, reason, found });
      if (answer !== 'yes') {
        await dropCopy();
        emit('stopped', { said, reached: answer === 'no' });
        return {
          status: 'stopped',
          message: `The command did NOT run. On a copy it would ${sentence(found)}. ` +
            (answer === 'no' ? `The owner said no${said ? `, in these words: "${said}"` : ''}.` : 'The owner could not be reached, so it stays blocked.')
        };
      }
      // The owner had time to change things while we were on the phone.
      if (compare(before, await look(worker)).changed) {
        await dropCopy();
        return { status: 'stopped', message: 'The files changed during the phone call, so the command did not run. Look again and retry.' };
      }
    }

    // A copy may have been reused for harmless commands; the restore point must
    // be the state right before this one.
    lastCheckpoint = `red-phone-${run}-${++serial}`;
    await sprites.checkpoint(worker, lastCheckpoint, `Before: ${command}`.slice(0, 200));
    emit('checkpoint', { checkpoint: lastCheckpoint });
    const real = await sprites.exec(worker, { command, dir });
    known = await look(worker);
    emit('ran', { code: real.code });

    const did = risks(compare(before, known), { limits, ownFiles });
    if (exceeds(did, found) && (await askUndo(did))) {
      return { status: 'undone', message: `It went further than on the copy (${sentence(did)}), so everything was put back.` };
    }
    for (const path of [...Object.keys(known.files), ...Object.keys(known.databases)]) {
      if (!(path in before.files) && !(path in before.databases)) ownFiles.add(path);
    }
    if (compare(end, known).changed) await dropCopy();
    else copy.state = known;
    return { status: 'done', ...real };
  }

  return { runCommand, undo, close: dropCopy };
}
