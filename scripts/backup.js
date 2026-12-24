// Copies the database while the app keeps running.
//   npm run backup                          into data/backups
//   npm run backup /mnt/backups keep 14     into another folder; keeps the newest 14 copies and deletes older ones
// Run it every night, and keep copies on another machine: they hold your customers' contacts and the opt-out list.
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../src/config.js';

const NAME = /^app-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}\.db$/;

export function backup({ dbPath, folder = 'data/backups', keep = 0, now = new Date() }) {
  if (!existsSync(dbPath)) throw new Error(`There is no database at ${resolve(dbPath)}.`);
  mkdirSync(folder, { recursive: true });
  const file = join(folder, `app-${now.toISOString().replace(/[:.]/g, '-').replace('Z', '')}.db`), partial = `${file}.partial`;
  const db = new DatabaseSync(dbPath);
  try { db.exec('PRAGMA busy_timeout=10000'); db.prepare('VACUUM INTO ?').run(partial); } catch (e) { rmSync(partial, { force: true }); throw e; } finally { db.close(); }
  chmodSync(partial, 0o600); // personal data: only for the user the app runs as
  const copy = new DatabaseSync(partial, { readOnly: true });
  let state; try { state = copy.prepare('PRAGMA quick_check').get().quick_check; } finally { copy.close(); }
  if (state !== 'ok') throw new Error(`The copy is damaged (${state}), and so may be the database. It is in ${partial}.`);
  renameSync(partial, file); // a file with the final name is always complete
  const old = keep > 0 ? readdirSync(folder).filter((f) => NAME.test(f)).sort().slice(0, -keep) : [];
  for (const f of old) rmSync(join(folder, f));
  return { file: resolve(file), size: statSync(file).size, deleted: old.length };
}

// Plain words, because npm in PowerShell swallows anything that starts with dashes.
export function options(args) {
  const at = args.findIndex((a) => /^(--)?keep$/.test(a)), rest = args.filter((_, i) => at < 0 || (i !== at && i !== at + 1)), number = at < 0 ? '0' : args[at + 1];
  if (rest.length > 1 || rest[0]?.startsWith('-') || !/^\d+$/.test(number)) throw new Error('Use: npm run backup, or with a folder and how many copies to keep: npm run backup /mnt/backups keep 14');
  return { folder: rest[0], keep: Number(number) };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  try {
    const r = backup({ dbPath: loadConfig().dbPath, ...options(process.argv.slice(2)) });
    console.log(`Saved ${r.file} (${(r.size / 1e6).toFixed(1)} MB)${r.deleted ? `, deleted ${r.deleted} older` : ''}.`);
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
