import type { DatabaseSync } from 'node:sqlite';

/** A timing observation, not a delivery or terminal-state authority. */
export function createSqliteTurnStarts(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS turn_started_receipts (
    delivery_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, worker_id TEXT NOT NULL,
    start_attempt_id TEXT NOT NULL, dispatch_attempt_id TEXT NOT NULL, started_at INTEGER NOT NULL)`);
  db.exec(`CREATE TABLE IF NOT EXISTS turn_ended_observations (
    delivery_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, worker_id TEXT NOT NULL,
    start_attempt_id TEXT NOT NULL, dispatch_attempt_id TEXT NOT NULL, ended_at INTEGER NOT NULL)`);
  const get = db.prepare('SELECT * FROM turn_started_receipts WHERE delivery_id=?');
  return {
    record(workerId: string, sessionId: string, startAttemptId: string, dispatchAttemptId: string, deliveryId: string, startedAt: number): boolean {
      if (!Number.isSafeInteger(startedAt) || startedAt < 0 || startedAt > Date.now()) return false;
      const valid = db.prepare(`SELECT 1 FROM message_delivery d JOIN sessions s ON s.id=d.session_id
        WHERE d.id=? AND d.session_id=? AND s.worker_id=? AND d.kind='prompt' AND d.state IN ('sending','delivered')
          AND d.dispatch_worker_id=? AND d.dispatch_start_attempt_id=? AND d.dispatch_attempt_id=? AND d.created_at<=?`).get(deliveryId, sessionId, workerId, workerId, startAttemptId, dispatchAttemptId, startedAt);
      if (!valid) return false;
      db.prepare('INSERT OR IGNORE INTO turn_started_receipts VALUES (?, ?, ?, ?, ?, ?)').run(deliveryId, sessionId, workerId, startAttemptId, dispatchAttemptId, startedAt);
      const row = get.get(deliveryId);
      return !!row && row['session_id'] === sessionId && row['worker_id'] === workerId && row['start_attempt_id'] === startAttemptId && row['dispatch_attempt_id'] === dispatchAttemptId && row['started_at'] === startedAt;
    },
    recordEnd(workerId: string, sessionId: string, startAttemptId: string, dispatchAttemptId: string, deliveryId: string, endedAt: number): boolean {
      if (!Number.isSafeInteger(endedAt) || endedAt < 0 || endedAt > Date.now()) return false;
      const valid = db.prepare(`SELECT 1 FROM message_delivery d JOIN sessions s ON s.id=d.session_id
        WHERE d.id=? AND d.session_id=? AND s.worker_id=? AND d.kind='prompt' AND d.state IN ('sending','delivered')
          AND d.dispatch_worker_id=? AND d.dispatch_start_attempt_id=? AND d.dispatch_attempt_id=? AND d.created_at<=?`).get(deliveryId, sessionId, workerId, workerId, startAttemptId, dispatchAttemptId, endedAt);
      if (!valid) return false;
      db.prepare('INSERT OR IGNORE INTO turn_ended_observations VALUES (?, ?, ?, ?, ?, ?)').run(deliveryId, sessionId, workerId, startAttemptId, dispatchAttemptId, endedAt);
      const row = db.prepare('SELECT * FROM turn_ended_observations WHERE delivery_id=?').get(deliveryId);
      return !!row && row['session_id'] === sessionId && row['worker_id'] === workerId && row['start_attempt_id'] === startAttemptId && row['dispatch_attempt_id'] === dispatchAttemptId && row['ended_at'] === endedAt;
    },
    listCompleted(sessionId: string, deliveryIds: readonly string[]): Readonly<Record<string, { startedAt: number; endedAt: number }>> {
      if (deliveryIds.length === 0 || deliveryIds.length > 50) return {};
      const rows = db.prepare(`SELECT r.delivery_id, r.started_at, e.ended_at FROM turn_started_receipts r
        JOIN turn_ended_observations e ON e.delivery_id=r.delivery_id AND e.session_id=r.session_id AND e.worker_id=r.worker_id AND e.start_attempt_id=r.start_attempt_id AND e.dispatch_attempt_id=r.dispatch_attempt_id AND e.ended_at>=r.started_at
        JOIN message_delivery d ON d.id=r.delivery_id AND d.session_id=r.session_id AND d.dispatch_worker_id=r.worker_id AND d.dispatch_start_attempt_id=r.start_attempt_id AND d.dispatch_attempt_id=r.dispatch_attempt_id
        WHERE r.session_id=? AND r.delivery_id IN (${deliveryIds.map(() => '?').join(',')})`).all(sessionId, ...deliveryIds);
      return Object.fromEntries(rows.map(row => [String(row['delivery_id']), { startedAt: Number(row['started_at']), endedAt: Number(row['ended_at']) }]));
    },
    list(sessionId: string, deliveryIds: readonly string[]): Readonly<Record<string, number>> {
      if (deliveryIds.length === 0 || deliveryIds.length > 50) return {};
      const rows = db.prepare(`SELECT r.delivery_id, r.started_at FROM turn_started_receipts r JOIN message_delivery d ON d.id=r.delivery_id
        WHERE r.session_id=? AND r.delivery_id IN (${deliveryIds.map(() => '?').join(',')}) AND d.session_id=r.session_id AND d.dispatch_worker_id=r.worker_id AND d.dispatch_start_attempt_id=r.start_attempt_id AND d.dispatch_attempt_id=r.dispatch_attempt_id`).all(sessionId, ...deliveryIds);
      return Object.fromEntries(rows.map(row => [String(row['delivery_id']), Number(row['started_at'])]));
    }
  };
}
