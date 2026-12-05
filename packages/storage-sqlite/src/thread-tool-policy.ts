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
  const canWrite = (accountId: string, loginId: string, requireAdmin: boolean): boolean => !!db.prepare(`SELECT 1 FROM users u JOIN logins l ON l.user_id=u.id
    WHERE u.id=? AND l.id=? AND l.expires_at>? AND u.disabled_at IS NULL AND u.deleted_at IS NULL
      AND u.email_verified_at IS NOT NULL AND (?=0 OR u.hub_admin=1)`).get(accountId, loginId, Date.now(), requireAdmin ? 1 : 0);
  const authorized = (accountId: string, loginId: string, requireAdmin: boolean, write: () => void): boolean => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const allowed = canWrite(accountId, loginId, requireAdmin);
      if (allowed) write();
      db.exec('COMMIT');
      return allowed;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  return {
    getGlobal(): boolean { const row = global.get() as { enabled: number } | undefined; return row ? row.enabled === 1 : true; },
    getPersonal(accountId: string): ThreadToolPersonalPolicy { const row = personal.get(accountId) as { personal: ThreadToolPersonalPolicy } | undefined; return row?.personal ?? 'inherit'; },
    setGlobalAuthorized(accountId: string, loginId: string, enabled: boolean): boolean { return authorized(accountId, loginId, true, () => { setGlobal.run(enabled ? 1 : 0); }); },
    setPersonalAuthorized(accountId: string, loginId: string, value: ThreadToolPersonalPolicy): boolean { return authorized(accountId, loginId, false, () => { setPersonal.run(accountId, value); }); },
    setGlobal(enabled: boolean): void { setGlobal.run(enabled ? 1 : 0); },
    setPersonal(accountId: string, value: ThreadToolPersonalPolicy): void { setPersonal.run(accountId, value); }
  };
}
