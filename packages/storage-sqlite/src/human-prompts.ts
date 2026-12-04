import type { DatabaseSync } from 'node:sqlite';
import { applyEvent, type HumanPromptStore } from '@agent-hub/domain';
import { toSession } from './mappers.ts';
import { admittedPrompt } from './admitted-prompt.ts';
import { inTransaction } from './tx.ts';
import { createHash } from 'node:crypto';
import { insertPromptInQueue } from './deliveries.ts';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export function createSqliteHumanPrompts(db: DatabaseSync): HumanPromptStore {
  db.exec(`CREATE TABLE IF NOT EXISTS human_prompt_receipt (
    session_id TEXT NOT NULL, client_message_id TEXT NOT NULL, actor_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL, seq INTEGER NOT NULL, turn INTEGER NOT NULL, delivery_id TEXT NOT NULL,
    PRIMARY KEY(session_id, client_message_id))`);
  return {
    async hasReceipt(sessionId, clientMessageId) {
      return !!db.prepare('SELECT 1 FROM human_prompt_receipt WHERE session_id=? AND client_message_id=?').get(sessionId, clientMessageId);
    },
    async lookup(sessionId, clientMessageId, actorId, fingerprint) {
      const prior = db.prepare('SELECT * FROM human_prompt_receipt WHERE session_id=? AND client_message_id=?').get(sessionId, clientMessageId);
      if (!prior) return { kind: 'missing' as const };
      if (prior['actor_id'] !== actorId || prior['fingerprint'] !== digest(fingerprint)) return { kind: 'conflict' as const };
      return { kind: 'replay' as const, ack: { seq: Number(prior['seq']), turn: Number(prior['turn']), deliveryId: String(prior['delivery_id']), state: 'queued' as const } };
    },
    async admit(input) {
      return inTransaction(db, () => {
        if (input.clientMessageId !== undefined) {
          const prior = db.prepare('SELECT * FROM human_prompt_receipt WHERE session_id=? AND client_message_id=?').get(input.sessionId, input.clientMessageId);
          if (prior) {
            if (prior['actor_id'] !== input.actorId || prior['fingerprint'] !== digest(input.fingerprint)) return { kind: 'conflict' as const };
            return { kind: 'replay' as const, ack: { seq: Number(prior['seq']), turn: Number(prior['turn']), deliveryId: String(prior['delivery_id']), state: 'queued' as const } };
          }
          // Older and separately admitted messages cannot be safely attributed to this actor.
          const legacy = db.prepare(`SELECT 1 FROM journal WHERE session_id=? AND type='prompt' AND CASE WHEN json_valid(payload) THEN json_extract(payload,'$.clientMessageId')=? ELSE 0 END LIMIT 1`).get(input.sessionId, input.clientMessageId);
          if (legacy) return { kind: 'conflict' as const };
        }
        const row = db.prepare('SELECT * FROM sessions WHERE id=?').get(input.sessionId);
        if (!row) return { kind: 'conflict' as const };
        const current = toSession(row);
        const event = admittedPrompt(db, current, input.event);
        const session = applyEvent(current, event, input.now);
        const delivery = { id: input.deliveryId, sessionId: input.sessionId, seq: session.lastSeq, kind: 'prompt' as const, payload: input.payload, state: 'queued' as const, attempt: 0, nextAt: input.now, lastError: null, createdAt: input.now, updatedAt: input.now };
        db.prepare('INSERT INTO journal(session_id,seq,type,payload,at,turn) VALUES(?,?,?,?,?,?)').run(input.sessionId, session.lastSeq, 'prompt', JSON.stringify(event), input.now, session.turn);
        db.prepare('UPDATE sessions SET last_seq=?,turn=?,updated_at=?,status=? WHERE id=?').run(session.lastSeq, session.turn, input.now, session.status, input.sessionId);
        const claimed = insertPromptInQueue(db, delivery, true);
        if (input.clientMessageId !== undefined) db.prepare('INSERT INTO human_prompt_receipt VALUES(?,?,?,?,?,?,?)').run(input.sessionId, input.clientMessageId, input.actorId, digest(input.fingerprint), session.lastSeq, session.turn, input.deliveryId);
        return { kind: 'accepted' as const, ack: { seq: session.lastSeq, turn: session.turn, deliveryId: input.deliveryId, state: 'queued' as const }, session, event, delivery: claimed.delivery, send: claimed.send };
      });
    }
  };
}
