import { DatabaseSync } from 'node:sqlite';
import { statSync } from 'node:fs';
import { migrateLegacyThreads } from '../packages/storage-sqlite/src/thread-migration.ts';

try {
  const args = process.argv.slice(2);
  let path: string | undefined; let apply = false; let modeSeen = false; let offline = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--database' && !path && args[i + 1] && !args[i + 1]!.startsWith('--')) path = args[++i];
    else if ((args[i] === '--check' || args[i] === '--apply') && !modeSeen) { apply = args[i] === '--apply'; modeSeen = true; }
    else if (args[i] === '--offline' && !offline) offline = true;
    else throw new Error('Invalid options');
  }
  if (!path || apply !== offline) throw new Error('Apply requires explicit offline acknowledgement');
  if (!statSync(path).isFile()) throw new Error('Database path must be an existing file');
  const db = new DatabaseSync(path, { readOnly: !apply, open: true });
  try {
    const result = migrateLegacyThreads(db, { apply });
    console.log(JSON.stringify(result));
    if (result.skipped.missingSchema || result.skipped.drift) process.exitCode = 1;
  } finally { db.close(); }
} catch {
  // Never emit paths, SQLite values, or secrets supplied on the command line.
  console.error('Migration failed. Usage: node scripts/migrate-threads.ts --database PATH [--check | --apply --offline]. Apply requires a quiescent database.');
  process.exitCode = 1;
}
