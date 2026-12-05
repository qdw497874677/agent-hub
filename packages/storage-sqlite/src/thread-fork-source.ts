import type { DatabaseSync } from 'node:sqlite';
import { createSqliteExactTurn, EXACT_TURN_ROW_LIMIT, type ExactTurnStatus } from './exact-turn.ts';

export type FrozenTurn = {
  readonly sessionId: string;
  readonly turn: number;
  readonly promptSeq: number;
  readonly endedSeq: number;
  readonly deliveryId: string;
  readonly outcome: NonNullable<ExactTurnStatus['outcome']>;
};

/** Evidence only, not authorization. The inclusive cursor is the attributed terminal event,
 * not the next prompt's rewind point. Unknown or oversized evidence fails closed. */
export function createThreadForkSource(db: DatabaseSync) {
  const exact = createSqliteExactTurn(db);
  function turn(sessionId: string, number: number): FrozenTurn | null {
    const e = exact(sessionId, number);
    if (e.status !== 'terminal' || e.outcomeUnknown || e.promptSeq === null || e.endedSeq === null || !e.deliveryId || !e.outcome) return null;
    return { sessionId, turn: number, promptSeq: e.promptSeq, endedSeq: e.endedSeq, deliveryId: e.deliveryId, outcome: e.outcome };
  }
  return {
    turn,
    /** A Thread turn ID must resolve to this exact canonical session and prompt. */
    byTurnId(sessionId: string, turnId: string): FrozenTurn | null {
      try {
        const rows = db.prepare(`SELECT t.seq, j.turn FROM human_thread_turns t JOIN journal j ON j.session_id=t.session_id AND j.seq=t.seq AND j.type='prompt' WHERE t.id=? AND t.session_id=? LIMIT 2`).all(turnId, sessionId);
        if (rows.length !== 1 || typeof rows[0]!.turn !== 'number') return null;
        const result = turn(sessionId, rows[0]!.turn);
        return result && result.promptSeq === rows[0]!.seq ? result : null;
      } catch { return null; }
    },
    latest(sessionId: string): FrozenTurn | null {
      try {
        const rows = db.prepare(`SELECT turn FROM journal WHERE session_id=? AND type='prompt' ORDER BY seq DESC LIMIT ?`).all(sessionId, EXACT_TURN_ROW_LIMIT + 1);
        if (rows.length > EXACT_TURN_ROW_LIMIT) return null;
        for (const row of rows) {
          if (typeof row.turn !== 'number' || !Number.isSafeInteger(row.turn) || row.turn <= 0) return null;
          const evidence = exact(sessionId, row.turn);
          if (evidence.status === 'unknown') return null;
          if (evidence.status === 'terminal') return turn(sessionId, row.turn);
        }
      } catch { /* Missing or inconsistent evidence is not a stable boundary. */ }
      return null;
    },
  };
}
