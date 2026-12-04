import type { DatabaseSync } from 'node:sqlite';
import { serializeOptions } from './agent-handoffs.ts';
import { inTransaction } from './tx.ts';

/** A row survives process restart: loss of the live attempt is never permission to retry. */
export interface ModelResumeClaim {
  readonly sessionId: string;
  readonly workerId: string;
  readonly ref: string;
  readonly originalModel: string;
  readonly target: string;
  readonly attemptId: string;
  readonly connectionId: string;
}
export interface ModelResumeRecord extends ModelResumeClaim { readonly state: 'claimed' | 'unknown' }

export function createSqliteModelResumes(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS model_resume (
    session_id TEXT PRIMARY KEY, worker_id TEXT NOT NULL, ref TEXT NOT NULL,
    original_model TEXT NOT NULL, target TEXT NOT NULL, attempt_id TEXT NOT NULL,
    connection_id TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('claimed','unknown'))
  )`);
  // In-memory timers and socket generations cannot survive Hub restart.
  db.exec("UPDATE model_resume SET state='unknown' WHERE state='claimed'");
  type Row = { session_id: string; worker_id: string; ref: string; original_model: string; target: string; attempt_id: string; connection_id: string; state: 'claimed' | 'unknown' };
  const byId = (id: string): ModelResumeRecord | null => {
    const row = db.prepare('SELECT * FROM model_resume WHERE session_id=?').get(id) as Row | undefined;
    return row ? { sessionId: row.session_id, workerId: row.worker_id, ref: row.ref, originalModel: row.original_model, target: row.target, attemptId: row.attempt_id, connectionId: row.connection_id, state: row.state } : null;
  };
  return {
    byId,
    claim(input: ModelResumeClaim): boolean {
      return inTransaction(db, () => {
        const session = db.prepare('SELECT agent_id, worker_id, agent_session, model FROM sessions WHERE id=?').get(input.sessionId);
        if (!session || session['agent_id'] !== 'opencode' || session['worker_id'] !== input.workerId || session['agent_session'] !== input.ref || session['model'] !== input.originalModel || byId(input.sessionId)) return false;
        db.prepare("INSERT INTO model_resume VALUES (?,?,?,?,?,?,?,'claimed')").run(input.sessionId, input.workerId, input.ref, input.originalModel, input.target, input.attemptId, input.connectionId);
        return true;
      });
    },
    /** Only explicit restore may replace unresolved evidence, and only with the old model. */
    restore(input: ModelResumeClaim): boolean {
      return inTransaction(db, () => {
        const previous = byId(input.sessionId);
        if (!previous || previous.state !== 'unknown' || input.target !== previous.originalModel || input.originalModel !== previous.originalModel || input.workerId !== previous.workerId || input.ref !== previous.ref || input.attemptId === previous.attemptId) return false;
        const session = db.prepare('SELECT agent_id, worker_id, agent_session, model FROM sessions WHERE id=?').get(input.sessionId);
        if (!session || session['agent_id'] !== 'opencode' || session['worker_id'] !== input.workerId || session['agent_session'] !== input.ref || session['model'] !== input.originalModel) return false;
        return Number(db.prepare("UPDATE model_resume SET target=?, attempt_id=?, connection_id=?, state='claimed' WHERE session_id=? AND state='unknown'").run(input.target, input.attemptId, input.connectionId, input.sessionId).changes) === 1;
      });
    },
    unknown(input: ModelResumeClaim): boolean {
      return Number(db.prepare("UPDATE model_resume SET state='unknown' WHERE session_id=? AND state='claimed' AND attempt_id=? AND connection_id=? AND worker_id=?").run(input.sessionId, input.attemptId, input.connectionId, input.workerId).changes) === 1;
    },
    settle(input: ModelResumeClaim, ref: string, observedModel: unknown, options?: unknown, turnOnly = false): boolean {
      if (ref !== input.ref || observedModel !== input.target || typeof observedModel !== 'string' || Buffer.byteLength(observedModel) > 2048) return false;
      let serialized = serializeOptions(options);
      if (serialized) {
        const models = Array.isArray(options) ? options.filter((o: { id?: unknown }) => o.id === 'model') : [];
        if (models.length !== 1 || models[0].kind !== 'select' || models[0].current !== input.target) serialized = null;
      }
      return inTransaction(db, () => {
        const row = byId(input.sessionId);
        if (!row || row.state !== 'claimed' || row.attemptId !== input.attemptId || row.connectionId !== input.connectionId || row.workerId !== input.workerId || row.ref !== input.ref || row.originalModel !== input.originalModel || row.target !== input.target) return false;
        if (!serialized) {
          const existing = db.prepare('SELECT option_spec FROM sessions WHERE id=?').get(input.sessionId)?.['option_spec'];
          try {
            const parsed: unknown = JSON.parse(typeof existing === 'string' ? existing : '[]');
            const valid = serializeOptions(parsed);
            if (!valid || !Array.isArray(parsed)) return false;
            const models = parsed.filter((option: { id: string }) => option.id === 'model');
            if (models.length !== 1 || models[0].kind !== 'select') return false;
            serialized = JSON.stringify(parsed.map((option: { id: string; kind: string }) => option.id === 'model' && option.kind === 'select' ? { ...option, current: input.target } : option));
          } catch { return false; }
        }
        const result = turnOnly
          ? db.prepare("UPDATE sessions SET model=?, option_spec=? WHERE id=? AND agent_id='opencode' AND worker_id=? AND agent_session=? AND model=?").run(input.target, serialized, input.sessionId, input.workerId, input.ref, input.originalModel)
          : input.target === input.originalModel
          ? db.prepare("UPDATE sessions SET option_spec=? WHERE id=? AND agent_id='opencode' AND worker_id=? AND agent_session=? AND model=?").run(serialized, input.sessionId, input.workerId, input.ref, input.originalModel)
          : db.prepare("UPDATE sessions SET model=?, model_pinned=1, options=json_set(options,'$.model',?), option_spec=? WHERE id=? AND agent_id='opencode' AND worker_id=? AND agent_session=? AND model=?").run(input.target, input.target, serialized, input.sessionId, input.workerId, input.ref, input.originalModel);
        if (Number(result.changes) !== 1) return false;
        db.prepare('DELETE FROM model_resume WHERE session_id=?').run(input.sessionId);
        return true;
      });
    }
  };
}
