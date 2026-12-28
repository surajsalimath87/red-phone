// Real folders standing in for Sprites, so the tests run real commands.
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export async function localSprites() {
  const root = await mkdtemp(join(tmpdir(), 'red-phone-'));
  const at = (name) => join(root, 'sprites', name);
  const saved = (id) => join(root, 'checkpoints', id);
  const copy = (a, b) => cp(a, b, { recursive: true, preserveTimestamps: true });
  await mkdir(at('worker'), { recursive: true });
  return {
    root, at,
    exec: (name, { command, argv = ['/bin/sh', '-c', command] }) =>
      new Promise((resolve, reject) => {
        const child = spawn(argv[0], argv.slice(1), { cwd: at(name) });
        let stdout = '', stderr = '';
        child.stdout.on('data', (d) => (stdout += d));
        child.stderr.on('data', (d) => (stderr += d));
        child.on('error', reject);
        child.on('exit', (code) => setTimeout(() => resolve({ code, stdout, stderr }), 5));
      }),
    checkpoint: (name, id) => copy(at(name), saved(id)),
    fork: (name, id, target) => copy(saved(id), at(target)),
    async restore(name, id) {
      await rm(at(name), { recursive: true });
      await copy(saved(id), at(name));
    },
    remove: (name) => rm(at(name), { recursive: true, force: true }),
    destroy: () => rm(root, { recursive: true, force: true })
  };
}
