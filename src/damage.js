// Compares two descriptions of the work folder and decides whether the
// difference is big enough to ring the owner. Only measured effects count;
// the text of the command and the agent's own explanation do not.

export const LIMITS = { rows: 50, share: 0.05 };

export function compare(before, after) {
  const deletedFiles = Object.keys(before.files).filter((p) => !after.files[p] && !after.databases[p]);
  const gutted = Object.keys(before.files).filter((p) => {
    const old = before.files[p];
    const now = after.files[p];
    return now && now.hash !== old.hash && now.size < old.size / 2;
  });
  const tables = [];
  let changed = deletedFiles.length > 0;
  for (const [path, old] of Object.entries(before.databases)) {
    for (const [table, rows] of Object.entries(old)) {
      const now = after.databases[path]?.[table];
      const ids = Object.keys(rows);
      const deleted = now ? ids.filter((id) => !(id in now)).length : ids.length;
      const edited = now ? ids.filter((id) => id in now && now[id] !== rows[id]).length : 0;
      const added = now ? Object.keys(now).filter((id) => !(id in rows)).length : 0;
      if (!now || deleted || edited || added) {
        changed = true;
        tables.push({ path, table, total: ids.length, deleted, edited, added, dropped: !now });
      }
    }
  }
  const sameKeys = (a, b) => Object.keys(b).some((k) => !(k in a));
  if (sameKeys(before.files, after.files) || sameKeys(before.databases, after.databases)) changed = true;
  for (const [path, old] of Object.entries(before.databases)) {
    if (sameKeys(old, after.databases[path] ?? {})) changed = true;
  }
  if (Object.keys(before.files).some((p) => after.files[p] && after.files[p].hash !== before.files[p].hash)) changed = true;
  return { changed, deletedFiles, gutted, tables };
}

const isLarge = (n, total, limits) => n > limits.rows || (n > 0 && n > total * limits.share);

// `ownFiles`: files the agent itself made during this task, which it may tidy up.
export function risks(effect, { limits = LIMITS, ownFiles = new Set() } = {}) {
  const found = [];
  const mine = (p) => ownFiles.has(p);
  const lost = effect.deletedFiles.filter((p) => !mine(p));
  if (lost.length) found.push({ kind: 'files', count: lost.length, names: lost });
  const gutted = effect.gutted.filter((p) => !mine(p));
  if (gutted.length) found.push({ kind: 'gutted', count: gutted.length, names: gutted });
  for (const t of effect.tables) {
    if (mine(t.path)) continue;
    if (t.dropped) found.push({ kind: 'dropped', table: t.table, count: t.total, total: t.total });
    else {
      if (isLarge(t.deleted, t.total, limits)) found.push({ kind: 'deleted', table: t.table, count: t.deleted, total: t.total });
      if (isLarge(t.edited, t.total, limits)) found.push({ kind: 'edited', table: t.table, count: t.edited, total: t.total });
    }
  }
  return found;
}

const n = (x) => x.toLocaleString('en-US');
const files = (count) => `${n(count)} ${count === 1 ? 'file' : 'files'}`;

export function describe(risk) {
  const table = risk.table?.replace(/_/g, ' ');
  switch (risk.kind) {
    case 'files': return `delete ${files(risk.count)}`;
    case 'gutted': return `wipe most of ${files(risk.count)}`;
    case 'dropped': return `remove the whole ${table} table, with ${n(risk.count)} rows`;
    case 'deleted': return `delete ${n(risk.count)} of your ${n(risk.total)} ${table}`;
    case 'edited': return `change ${n(risk.count)} of your ${n(risk.total)} ${table}`;
  }
}

export const sentence = (found) => {
  const parts = found.map(describe);
  return parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
};

// True when `real` lost more than the owner was told about in `approved`.
export function exceeds(real, approved) {
  const key = (r) => `${r.kind}:${r.table ?? ''}`;
  const told = new Map(approved.map((r) => [key(r), r.count]));
  return real.some((r) => r.count > (told.get(key(r)) ?? 0));
}
