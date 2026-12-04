import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { inTransaction } from './tx.ts';

export const THREAD_DRAFT_LIMIT = 100;
export const THREAD_DRAFT_ALTERNATIVES_LIMIT = 10;
export const THREAD_DRAFT_BODY_BYTES = 64 * 1024;

export interface ThreadDraftBody {
  text: string;
  projectId: string | null;
  workerId: string | null;
  workspaceId: string | null;
  agentId: string | null;
  model: string | null;
  options: Record<string, string>;
  attachmentIds: string[];
}
export interface ThreadDraftAlternative { id: string; baseRevision: number; body: ThreadDraftBody; createdAt: number }
export interface ThreadDraft { draftId: string; revision: number; acceptedRevision: number | null; body: ThreadDraftBody; updatedAt: number; alternatives: ThreadDraftAlternative[] }
export type ThreadDraftPutResult = { kind: 'saved'; draft: ThreadDraft } | { kind: 'conflict'; draft: ThreadDraft; alternative: ThreadDraftAlternative } | { kind: 'missing' } | { kind: 'limit' };
export interface ThreadDraftsStore {
  list(userId: string): ThreadDraft[];
  get(userId: string, draftId: string): ThreadDraft | null;
  put(userId: string, draftId: string, baseRevision: number, body: ThreadDraftBody): ThreadDraftPutResult;
}

export function initializeThreadDraftSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS human_thread_draft (
      account_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      draft_id TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL, updated_at INTEGER NOT NULL,
      accepted_revision INTEGER,
      PRIMARY KEY(account_id, draft_id)
    );
    CREATE TABLE IF NOT EXISTS thread_draft_alternatives (
      account_id TEXT NOT NULL, draft_id TEXT NOT NULL, id TEXT NOT NULL, base_revision INTEGER NOT NULL,
      body TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY(account_id, draft_id, id),
      FOREIGN KEY(account_id, draft_id) REFERENCES human_thread_draft(account_id, draft_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS human_thread_draft_updated ON human_thread_draft(account_id, updated_at DESC, draft_id);
  `);
}

export function createSqliteThreadDrafts(db: DatabaseSync): ThreadDraftsStore {
  initializeThreadDraftSchema(db);
  type Row = { draft_id: string; revision: number; accepted_revision: number | null; body: string; updated_at: number };
  type AltRow = { id: string; base_revision: number; body: string; created_at: number };
  const hydrate = (userId: string, row: Row): ThreadDraft => ({
    draftId: row.draft_id, revision: row.revision, acceptedRevision: row.accepted_revision, body: JSON.parse(row.body), updatedAt: row.updated_at,
    alternatives: (db.prepare('SELECT id, base_revision, body, created_at FROM thread_draft_alternatives WHERE account_id = ? AND draft_id = ? ORDER BY created_at, id').all(userId, row.draft_id) as unknown as AltRow[])
      .map(a => ({ id: a.id, baseRevision: a.base_revision, body: JSON.parse(a.body), createdAt: a.created_at }))
  });
  const get = (userId: string, draftId: string): ThreadDraft | null => {
    const row = db.prepare('SELECT draft_id, revision, accepted_revision, body, updated_at FROM human_thread_draft WHERE account_id = ? AND draft_id = ?').get(userId, draftId) as Row | undefined;
    return row ? hydrate(userId, row) : null;
  };
  // Empty unaccepted rows are still editable and count toward the quota. A clean
  // accepted row is retained for its receipt but consumes no active slot.
  const activeCount = db.prepare(`SELECT COUNT(*) AS n FROM human_thread_draft d
    WHERE d.account_id = ? AND (d.accepted_revision IS NULL OR d.revision != d.accepted_revision
      OR EXISTS (SELECT 1 FROM thread_draft_alternatives a WHERE a.account_id=d.account_id AND a.draft_id=d.draft_id))`);
  return {
    get,
    list(userId) {
      return (db.prepare(`SELECT d.draft_id, d.revision, d.accepted_revision, d.body, d.updated_at FROM human_thread_draft d
        WHERE d.account_id = ? AND (
          ((d.accepted_revision IS NULL OR d.revision != d.accepted_revision)
            AND (length(json_extract(d.body,'$.text')) > 0 OR json_array_length(d.body,'$.attachmentIds') > 0))
          OR EXISTS (SELECT 1 FROM thread_draft_alternatives a WHERE a.account_id=d.account_id AND a.draft_id=d.draft_id
            AND (length(json_extract(a.body,'$.text')) > 0 OR json_array_length(a.body,'$.attachmentIds') > 0)))
        ORDER BY d.updated_at DESC, d.draft_id`).all(userId) as unknown as Row[]).map(row => hydrate(userId, row));
    },
    put(userId, draftId, baseRevision, body) {
      return inTransaction(db, () => {
        const current = get(userId, draftId);
        if (!current && baseRevision !== 0) return { kind: 'missing' };
        const json = JSON.stringify({ ...body, options: Object.fromEntries(Object.entries(body.options).sort(([a], [b]) => a.localeCompare(b))) });
        if (Buffer.byteLength(json) > THREAD_DRAFT_BODY_BYTES) return { kind: 'limit' };
        // Creating a row, editing clean accepted history, or attaching a new
        // conflict to it all activate a slot. Existing active drafts can still
        // be saved or retried at the cap.
        const active = current && (current.acceptedRevision === null || current.revision !== current.acceptedRevision || current.alternatives.length > 0);
        if (!active) {
          const count = activeCount.get(userId) as { n: number };
          if (count.n >= THREAD_DRAFT_LIMIT) return { kind: 'limit' };
        }
        const latest = db.prepare('SELECT MAX(updated_at) AS t FROM human_thread_draft WHERE account_id = ?').get(userId) as { t: number | null };
        const now = Math.max(Date.now(), (latest.t ?? 0) + 1);
        if (current && current.revision !== baseRevision) {
          const id = createHash('sha256').update(`${baseRevision}\n${json}`).digest('hex');
          let alternative = current.alternatives.find(a => a.id === id);
          if (!alternative) {
            if (current.alternatives.length >= THREAD_DRAFT_ALTERNATIVES_LIMIT) return { kind: 'limit' };
            db.prepare('INSERT INTO thread_draft_alternatives VALUES (?, ?, ?, ?, ?, ?)').run(userId, draftId, id, baseRevision, json, now);
            db.prepare('UPDATE human_thread_draft SET updated_at = ? WHERE account_id = ? AND draft_id = ?').run(now, userId, draftId);
            alternative = { id, baseRevision, body: JSON.parse(json), createdAt: now };
          }
          return { kind: 'conflict', draft: get(userId, draftId)!, alternative };
        }
        if (current) db.prepare('UPDATE human_thread_draft SET revision = revision + 1, body = ?, updated_at = ? WHERE account_id = ? AND draft_id = ?').run(json, now, userId, draftId);
        else db.prepare('INSERT INTO human_thread_draft (account_id, draft_id, revision, body, updated_at) VALUES (?, ?, 1, ?, ?)').run(userId, draftId, json, now);
        return { kind: 'saved', draft: get(userId, draftId)! };
      });
    }
  };
}
