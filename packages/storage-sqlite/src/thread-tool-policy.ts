import type { DatabaseSync } from 'node:sqlite';

export type ThreadToolPersonalPolicy = 'inherit' | 'disabled';

/** Independent switches: an absent global row is enabled, an absent account row inherits. */
export function createSqliteThreadToolPolicy(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS thread_tool_global_policy (id INTEGER PRIMARY KEY CHECK(id = 1), enabled INTEGER NOT NULL CHECK(enabled IN (0,1)));
    CREATE TABLE IF NOT EXISTS thread_tool_personal_policy (account_id TEXT PRIMARY KEY, personal TEXT NOT NULL CHECK(personal IN ('inherit','disabled')));`);
  const global = db.prepare('SELECT enabled FROM thread_tool_global_policy WHERE id = 1');
  const personal = db.prepare('SELECT personal FROM thread_tool_personal_policy WHERE account_id = ?');
  const setGlobal = db.prepare('INSERT INTO thread_tool_global_policy (id, enabled) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled');
  const setPersonal = db.prepare('INSERT INTO thread_tool_personal_policy (account_id, personal) VALUES (?, ?) ON CONFLICT(account_id) DO UPDATE SET personal = excluded.personal');
  return {
    getGlobal(): boolean { const row = global.get() as { enabled: number } | undefined; return row ? row.enabled === 1 : true; },
    getPersonal(accountId: string): ThreadToolPersonalPolicy { const row = personal.get(accountId) as { personal: ThreadToolPersonalPolicy } | undefined; return row?.personal ?? 'inherit'; },
    setGlobal(enabled: boolean): void { setGlobal.run(enabled ? 1 : 0); },
    setPersonal(accountId: string, value: ThreadToolPersonalPolicy): void { setPersonal.run(accountId, value); }
  };
}
