import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

// These are shadow indexes, not an admitted Thread or a grant of write access.
const DDL = `CREATE TABLE IF NOT EXISTS legacy_thread_alias (
  session_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL, owner_id TEXT NOT NULL, provenance TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS legacy_thread_cursor (
  session_id TEXT NOT NULL REFERENCES legacy_thread_alias(session_id), seq INTEGER NOT NULL,
  cursor INTEGER NOT NULL CHECK(cursor > 0), PRIMARY KEY(session_id, seq), UNIQUE(session_id, cursor)
);`;

const required: Record<string, string[]> = {
  sessions: ['id','task_id','created_by','bot_id','group_id','parent_session_id','workspace_id','origin_project_id'],
  tasks: ['id','project_id'], projects: ['id','deleted_at'], users: ['id','disabled_at','deleted_at'], journal: ['session_id','seq'],
  human_prompt_receipt: ['session_id','actor_id'], workspace_coordinator: ['session_id','project_id','workspace_id'],
  workspaces: ['id','project_id','kind','group_id','owner_task_id','base_workspace_id'], project_workspaces: ['project_id','workspace_id'],
  bot_direct_binding: ['session_id'], agent_group_sessions: ['session_id'], agent_group_deliveries: ['session_id'],
  connector_binding: ['main_session_id'], trigger_run: ['session_id'], channel_conversation: ['session_id'],
  agent_task_request: ['session_id','task_id'], task_dispatch: ['task_id','session_id'],
  agent_spawns: ['session_id'], session_provenance: ['session_id','actor_kind','actor_id','via','backfilled'],
  workspace_delegation: ['execution_session_id','account_id','coordinator_session_id','project_id','task_id']
};
// Bot v2 tables are optional on older databases, but a present incomplete table
// must never be treated as if it contained no exclusion evidence.
const optionalExclusions: Record<string, string[]> = {
  bot_chats: ['session_id'], bot_work: ['session_id', 'task_id']
};
const schemaCache = new WeakMap<DatabaseSync, { version: number; ready: boolean }>();
function schemaReady(db: DatabaseSync): boolean {
  const version = Number(db.prepare('PRAGMA main.schema_version').get()!.schema_version);
  const cached = schemaCache.get(db);
  if (cached?.version === version) return cached.ready;
  const hasColumns = (table: string, columns: string[]) => {
    const actual = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(r => r.name));
    return columns.every(c => actual.has(c));
  };
  const ready = Object.entries(required).every(([table, columns]) => hasColumns(table, columns)) &&
    Object.entries(optionalExclusions).every(([table, columns]) => {
      const object = db.prepare('SELECT type FROM sqlite_master WHERE name=? COLLATE NOCASE').get(table);
      return !object || (object.type === 'table' && hasColumns(table, columns));
    });
  schemaCache.set(db, { version, ready });
  return ready;
}
function tableExists(db: DatabaseSync, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? COLLATE NOCASE").get(name);
}
type Evidence = { projectId: string; ownerId: string; provenance: 'human-prompt' | 'coordinator' | 'human-delegation' };
function evidence(db: DatabaseSync, id: string, indexed = false): Evidence | null {
  const s = db.prepare(`SELECT id,task_id,created_by,bot_id,group_id,parent_session_id,workspace_id,origin_project_id FROM sessions WHERE id=?`).get(id);
  if (!s || typeof s.created_by !== 'string' || !s.created_by || s.bot_id !== null || s.group_id !== null ||
      !db.prepare('SELECT 1 FROM users WHERE id=? AND disabled_at IS NULL AND deleted_at IS NULL').get(s.created_by)) return null;
  const p = db.prepare('SELECT actor_kind,actor_id,via,backfilled FROM session_provenance WHERE session_id=?').get(id);
  if (p && !(p.backfilled === 1 && p.actor_kind === 'system' && p.actor_id === 'legacy' && ['web','fork'].includes(p.via as string)) &&
      !(p.backfilled === 0 && p.actor_kind === 'user' && p.actor_id === s.created_by && ['web','mobile','fork','rewind','handoff','continue_elsewhere'].includes(p.via as string))) return null;
  // Explicit container references always override apparent human evidence, including inactive bindings.
  const excluded = indexed ? ['SELECT 1 FROM temp.legacy_thread_excluded WHERE id=?'] : [
    'SELECT 1 FROM bot_direct_binding WHERE session_id=?', 'SELECT 1 FROM agent_group_sessions WHERE session_id=?',
    'SELECT 1 FROM agent_group_deliveries WHERE session_id=?', 'SELECT 1 FROM connector_binding WHERE main_session_id=?',
    'SELECT 1 FROM trigger_run WHERE session_id=?', 'SELECT 1 FROM channel_conversation WHERE session_id=?',
    'SELECT 1 FROM agent_task_request WHERE session_id=?', 'SELECT 1 FROM agent_spawns WHERE session_id=?',
    'SELECT 1 FROM task_dispatch WHERE session_id=?'
  ];
  if (!indexed) {
    if (tableExists(db, 'bot_chats')) excluded.push('SELECT 1 FROM bot_chats WHERE session_id=?');
    if (tableExists(db, 'bot_work')) excluded.push('SELECT 1 FROM bot_work WHERE session_id=?');
  }
  for (const sql of excluded) if (db.prepare(sql).get(id)) return null;
  if (s.task_id !== null) {
    if (typeof s.task_id !== 'string') return null;
    if (indexed ? db.prepare('SELECT 1 FROM temp.legacy_thread_excluded_task WHERE id=?').get(s.task_id)
      : db.prepare('SELECT 1 FROM agent_task_request WHERE task_id=? UNION ALL SELECT 1 FROM task_dispatch WHERE task_id=?').get(s.task_id, s.task_id) ||
        (tableExists(db, 'bot_work') && db.prepare('SELECT 1 FROM bot_work WHERE task_id=?').get(s.task_id))) return null;
    const t = db.prepare('SELECT project_id FROM tasks WHERE id=?').get(s.task_id);
    if (!t || typeof t.project_id !== 'string' || !t.project_id || !db.prepare('SELECT 1 FROM projects WHERE id=? AND deleted_at IS NULL').get(t.project_id)) return null;
    if (s.origin_project_id !== null && s.origin_project_id !== t.project_id) return null;
    const delegations = db.prepare('SELECT account_id,coordinator_session_id,project_id,task_id FROM workspace_delegation WHERE execution_session_id=?').all(id);
    let delegated = false;
    if (delegations.length) {
      if (delegations.length !== 1) return null;
      const d = delegations[0]!;
      if (d.account_id !== s.created_by || d.project_id !== t.project_id || d.task_id !== s.task_id || typeof d.coordinator_session_id !== 'string' || d.coordinator_session_id === id) return null;
      // Only an independently registered human coordinator may establish the source.
      if (!db.prepare('SELECT 1 FROM sessions WHERE id=? AND task_id IS NULL').get(d.coordinator_session_id)) return null;
      const coord = evidence(db, d.coordinator_session_id, indexed);
      if (!coord || coord.provenance !== 'coordinator' || coord.ownerId !== s.created_by || coord.projectId !== t.project_id) return null;
      const context = db.prepare(`SELECT ew.kind,ew.project_id,ew.group_id,ew.owner_task_id,ew.base_workspace_id,cs.workspace_id coordinator_workspace
        FROM workspaces ew JOIN sessions cs ON cs.id=? WHERE ew.id=?`).get(d.coordinator_session_id, s.workspace_id as string);
      if (!context || context.kind !== 'temporary' || context.project_id !== t.project_id || context.group_id !== null || context.owner_task_id !== s.task_id || context.base_workspace_id !== context.coordinator_workspace) return null;
      delegated = true;
    } else if (!db.prepare('SELECT 1 FROM human_prompt_receipt WHERE session_id=? AND actor_id=?').get(id, s.created_by)) return null;
    if (db.prepare('SELECT 1 FROM human_prompt_receipt WHERE session_id=? AND actor_id<>?').get(id, s.created_by)) return null;
    if (s.workspace_id !== null) {
      if (typeof s.workspace_id !== 'string') return null;
      const workspace = db.prepare('SELECT project_id,group_id FROM workspaces WHERE id=?').get(s.workspace_id);
      const links = db.prepare('SELECT project_id FROM project_workspaces WHERE workspace_id=?').all(s.workspace_id);
      if (!workspace || workspace.group_id !== null || (workspace.project_id !== null && workspace.project_id !== t.project_id) ||
          links.some(link => link.project_id !== t.project_id) || links.length > 1) return null;
    }
    return { projectId: t.project_id, ownerId: s.created_by, provenance: delegated ? 'human-delegation' : 'human-prompt' };
  }
  if (s.parent_session_id !== null || typeof s.workspace_id !== 'string' || typeof s.origin_project_id !== 'string') return null;
  const coord = db.prepare('SELECT project_id,workspace_id FROM workspace_coordinator WHERE session_id=?').get(id);
  if (!coord || coord.project_id !== s.origin_project_id || coord.workspace_id !== s.workspace_id) return null;
  const w = db.prepare('SELECT project_id,kind,group_id FROM workspaces WHERE id=?').get(s.workspace_id);
  if (!w || w.project_id !== coord.project_id || w.kind !== 'long_lived' || w.group_id !== null ||
      !db.prepare('SELECT 1 FROM projects WHERE id=? AND deleted_at IS NULL').get(coord.project_id as string)) return null;
  const links = db.prepare('SELECT project_id FROM project_workspaces WHERE workspace_id=?').all(s.workspace_id);
  if (links.length !== 1 || links[0]!.project_id !== coord.project_id) return null;
  return { projectId: coord.project_id as string, ownerId: s.created_by, provenance: 'coordinator' };
}

type Alias = { session_id: string; thread_id: string; project_id: string; owner_id: string; provenance: string };
function currentAlias(db: DatabaseSync, id: string): Alias | undefined {
  return tableExists(db, 'legacy_thread_alias') ? db.prepare('SELECT * FROM legacy_thread_alias WHERE session_id=?').get(id) as Alias | undefined : undefined;
}
function matches(a: Alias, e: Evidence): boolean {
  return a.project_id === e.projectId && a.owner_id === e.ownerId && a.provenance === e.provenance && /^thread_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(a.thread_id);
}
/** Unprivileged alias lookup only: caller must still authorize every read. Drift fails closed. */
export function lookupLegacyThread(db: DatabaseSync, sessionId: string): { threadId: string; projectId: string; ownerId: string; provenance: string } | null {
  const a = currentAlias(db, sessionId);
  if (!a) return null;
  if (!schemaReady(db)) return null;
  const e = evidence(db, sessionId);
  if (!tableExists(db, 'legacy_thread_cursor') || db.prepare(`SELECT 1 FROM legacy_thread_cursor c
    LEFT JOIN journal j ON j.session_id=c.session_id AND j.seq=c.seq
    WHERE c.session_id=? AND j.session_id IS NULL LIMIT 1`).get(sessionId)) return null;
  return e && matches(a, e) ? { threadId: a.thread_id, projectId: a.project_id, ownerId: a.owner_id, provenance: a.provenance } : null;
}
/** Reverse lookup is checked just like the session marker; never itself authorizes a read. */
export function lookupLegacyThreadById(db: DatabaseSync, threadId: string): (NonNullable<ReturnType<typeof lookupLegacyThread>> & { sessionId: string }) | null {
  if (!tableExists(db, 'legacy_thread_alias')) return null;
  const row = db.prepare('SELECT session_id FROM legacy_thread_alias WHERE thread_id=?').get(threadId);
  if (!row || typeof row.session_id !== 'string') return null;
  const alias = lookupLegacyThread(db, row.session_id);
  return alias?.threadId === threadId ? { ...alias, sessionId: row.session_id } : null;
}

/** Synchronous read only; unindexed journal entries explicitly mark the projection lagging. */
export function readLegacyThreadPage(db: DatabaseSync, sessionId: string, after: number, limit: number) {
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('invalid legacy thread page');
  const rows = db.prepare(`SELECT c.cursor,j.seq,j.type,j.payload,j.at,j.turn FROM legacy_thread_cursor c
    JOIN journal j ON j.session_id=c.session_id AND j.seq=c.seq
    WHERE c.session_id=? AND c.cursor>? ORDER BY c.cursor LIMIT ?`).all(sessionId, after, limit + 1);
  const requireReindex = !!db.prepare(`SELECT 1 FROM journal j LEFT JOIN legacy_thread_cursor c ON c.session_id=j.session_id AND c.seq=j.seq
    WHERE j.session_id=? AND c.seq IS NULL LIMIT 1`).get(sessionId);
  return { rows: rows.slice(0, limit), hasMore: rows.length > limit, requireReindex };
}
export interface ThreadMigrationResult {
  mode: 'check' | 'apply'; aliasesAdded: number; aliasesExisting: number; cursorsAdded: number;
  skipped: { missingSchema: number; unprovenOrExcluded: number; delegatedOrDispatch: number; drift: number; orphanAliases: number; orphanCursors: number };
}
/** Restart-safe shadow indexing on a quiescent database. Transactions contain at most chunkSize journal inserts. */
export function migrateLegacyThreads(db: DatabaseSync, options: { apply: boolean; chunkSize?: number }): ThreadMigrationResult {
  const size = options.chunkSize ?? 256;
  if (!Number.isSafeInteger(size) || size < 1 || size > 1000) throw new Error('chunkSize must be between 1 and 1000');
  const result: ThreadMigrationResult = { mode: options.apply ? 'apply' : 'check', aliasesAdded: 0, aliasesExisting: 0, cursorsAdded: 0, skipped: { missingSchema: 0, unprovenOrExcluded: 0, delegatedOrDispatch: 0, drift: 0, orphanAliases: 0, orphanCursors: 0 } };
  if (!schemaReady(db)) { result.skipped.missingSchema = 1; return result; }
  if (options.apply) db.exec(DDL);
  const hasCursor = tableExists(db, 'legacy_thread_cursor');
  const hasAlias = tableExists(db, 'legacy_thread_alias');
  // Materialize exclusion IDs once in in-memory temporary indexes, not repeated full scans
  // of legacy connector/dispatch tables for every session. These are never persisted.
  db.exec(`PRAGMA temp_store=MEMORY;
    CREATE TEMP TABLE legacy_thread_excluded(id TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TEMP TABLE legacy_thread_excluded_task(id TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TEMP TABLE legacy_thread_delegated(id TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TEMP TABLE legacy_thread_orphan_session(id TEXT PRIMARY KEY) WITHOUT ROWID;
    INSERT OR IGNORE INTO legacy_thread_excluded SELECT session_id FROM bot_direct_binding WHERE session_id IS NOT NULL;
    INSERT OR IGNORE INTO legacy_thread_excluded SELECT session_id FROM agent_group_sessions WHERE session_id IS NOT NULL;
    INSERT OR IGNORE INTO legacy_thread_excluded SELECT session_id FROM agent_group_deliveries WHERE session_id IS NOT NULL;
    INSERT OR IGNORE INTO legacy_thread_excluded SELECT main_session_id FROM connector_binding WHERE main_session_id IS NOT NULL;
    INSERT OR IGNORE INTO legacy_thread_excluded SELECT session_id FROM trigger_run WHERE session_id IS NOT NULL;
    INSERT OR IGNORE INTO legacy_thread_excluded SELECT session_id FROM channel_conversation WHERE session_id IS NOT NULL;
    INSERT OR IGNORE INTO legacy_thread_excluded SELECT session_id FROM agent_task_request WHERE session_id IS NOT NULL;
    INSERT OR IGNORE INTO legacy_thread_excluded SELECT session_id FROM agent_spawns WHERE session_id IS NOT NULL;
    INSERT OR IGNORE INTO legacy_thread_excluded SELECT session_id FROM task_dispatch WHERE session_id IS NOT NULL;
    INSERT OR IGNORE INTO legacy_thread_excluded_task SELECT task_id FROM agent_task_request WHERE task_id IS NOT NULL;
    INSERT OR IGNORE INTO legacy_thread_excluded_task SELECT task_id FROM task_dispatch WHERE task_id IS NOT NULL;
    INSERT OR IGNORE INTO legacy_thread_delegated SELECT execution_session_id FROM workspace_delegation WHERE execution_session_id IS NOT NULL;
    INSERT OR IGNORE INTO legacy_thread_delegated SELECT session_id FROM task_dispatch WHERE session_id IS NOT NULL;
    INSERT OR IGNORE INTO legacy_thread_delegated SELECT session_id FROM agent_task_request WHERE session_id IS NOT NULL;
    INSERT OR IGNORE INTO legacy_thread_delegated SELECT s.id FROM sessions s JOIN legacy_thread_excluded_task t ON t.id=s.task_id;`);
  try {
  if (tableExists(db, 'bot_chats')) db.exec('INSERT OR IGNORE INTO temp.legacy_thread_excluded SELECT session_id FROM bot_chats WHERE session_id IS NOT NULL');
  if (tableExists(db, 'bot_work')) db.exec(`
    INSERT OR IGNORE INTO temp.legacy_thread_excluded SELECT session_id FROM bot_work WHERE session_id IS NOT NULL;
    INSERT OR IGNORE INTO temp.legacy_thread_excluded_task SELECT task_id FROM bot_work WHERE task_id IS NOT NULL;`);
  if (hasAlias) result.skipped.orphanAliases = Number(db.prepare('SELECT count(*) n FROM legacy_thread_alias a LEFT JOIN sessions s ON s.id=a.session_id WHERE s.id IS NULL').get()!.n);
  if (hasCursor && hasAlias) {
    const orphans = `FROM legacy_thread_cursor c LEFT JOIN journal j ON j.session_id=c.session_id AND j.seq=c.seq LEFT JOIN legacy_thread_alias a ON a.session_id=c.session_id WHERE j.session_id IS NULL OR a.session_id IS NULL`;
    result.skipped.orphanCursors = Number(db.prepare(`SELECT count(*) n ${orphans}`).get()!.n);
    db.exec(`INSERT OR IGNORE INTO temp.legacy_thread_orphan_session SELECT c.session_id ${orphans}`);
  } else if (hasCursor) {
    result.skipped.orphanCursors = Number(db.prepare('SELECT count(*) n FROM legacy_thread_cursor').get()!.n);
    db.exec('INSERT OR IGNORE INTO temp.legacy_thread_orphan_session SELECT session_id FROM legacy_thread_cursor');
  }
  result.skipped.drift += result.skipped.orphanAliases + result.skipped.orphanCursors;
  let after = '';
  for (;;) {
    const sessions = db.prepare('SELECT id FROM sessions WHERE id > ? ORDER BY id LIMIT ?').all(after, size) as { id: string }[];
    if (!sessions.length) break;
    for (const { id } of sessions) {
      after = id;
      if (options.apply) db.exec('BEGIN IMMEDIATE');
      let eligible = false;
      try {
        const e = evidence(db, id, true); const existing = currentAlias(db, id);
        if (existing && (!e || !matches(existing, e))) result.skipped.drift++;
        else if (!e && db.prepare('SELECT 1 FROM temp.legacy_thread_delegated WHERE id=?').get(id)) result.skipped.delegatedOrDispatch++;
        else if (!e) result.skipped.unprovenOrExcluded++;
        else if (db.prepare('SELECT 1 FROM temp.legacy_thread_orphan_session WHERE id=?').get(id)) { /* already counted above */ }
        else {
          eligible = true;
          if (existing) result.aliasesExisting++;
          else {
            if (options.apply) db.prepare('INSERT INTO legacy_thread_alias VALUES(?,?,?,?,?)').run(id, `thread_${randomUUID()}`, e.projectId, e.ownerId, e.provenance);
            result.aliasesAdded++;
          }
        }
        if (options.apply) db.exec('COMMIT');
      } catch (err) { if (options.apply) db.exec('ROLLBACK'); throw err; }
      if (!eligible) continue;
      let seq: number | null = null;
      for (;;) {
        if (options.apply) db.exec('BEGIN IMMEDIATE');
        try {
          // Offline operation requires a quiescent database; the evidence snapshot is fixed.
          const rows = (seq === null
            ? db.prepare('SELECT seq FROM journal WHERE session_id=? ORDER BY seq LIMIT ?').all(id, size)
            : db.prepare('SELECT seq FROM journal WHERE session_id=? AND seq>? ORDER BY seq LIMIT ?').all(id, seq, size)) as { seq: number }[];
          if (!rows.length) { if (options.apply) db.exec('COMMIT'); break; }
          let next = hasCursor ? Number(db.prepare('SELECT COALESCE(MAX(cursor),0) n FROM legacy_thread_cursor WHERE session_id=?').get(id)!.n) : 0;
          for (const row of rows) {
            if (!Number.isSafeInteger(row.seq)) throw new Error('invalid journal sequence');
            seq = row.seq;
            if (hasCursor && db.prepare('SELECT 1 FROM legacy_thread_cursor WHERE session_id=? AND seq=?').get(id, seq)) continue;
            if (options.apply) db.prepare('INSERT INTO legacy_thread_cursor(session_id,seq,cursor) VALUES(?,?,?)').run(id, seq, ++next);
            result.cursorsAdded++;
          }
          if (options.apply) db.exec('COMMIT');
        } catch (err) { if (options.apply) db.exec('ROLLBACK'); throw err; }
      }
    }
  }
  return result;
  } finally {
    db.exec('DROP TABLE temp.legacy_thread_excluded; DROP TABLE temp.legacy_thread_excluded_task; DROP TABLE temp.legacy_thread_delegated; DROP TABLE temp.legacy_thread_orphan_session');
  }
}
