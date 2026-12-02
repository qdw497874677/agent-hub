import type { DatabaseSync } from 'node:sqlite';
import type { Session, SessionEvent } from '@agent-hub/domain';

/** Run inside atomic admission: a later queued input does not prove the
 * interrupted execution resumed. The same marker drives journal replay and SSE. */
export function admittedPrompt(db: DatabaseSync, session: Session, event: Extract<SessionEvent, {kind:'prompt'}>) {
  if (session.status !== 'interrupted') return event;
  const unresolved = db.prepare(`SELECT d.id FROM message_delivery d
    WHERE d.session_id=? AND d.kind='prompt' AND d.state='sending' AND NOT EXISTS (
      SELECT 1 FROM journal j WHERE j.session_id=d.session_id AND j.seq>d.seq AND j.type='ended'
        AND CASE WHEN json_valid(j.payload) THEN
          json_extract(j.payload,'$.kind')='ended' AND json_extract(j.payload,'$.deliveryId')=d.id
          AND json_type(j.payload,'$.outcomeUnknown') IS NULL
          AND NOT (json_extract(j.payload,'$.outcome')='interrupted' AND COALESCE(instr(json_extract(j.payload,'$.reason'),'outcome_unknown'),0)>0)
        ELSE 0 END
    ) LIMIT 1`).get(session.id);
  return unresolved ? { ...event, queuedBehindInterrupted: true as const } : event;
}
