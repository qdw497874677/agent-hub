import type { DatabaseSync } from 'node:sqlite';
import { openFirst } from './thread-turns.ts';

/** The recipient of an approval and the name on a prompt come from the
 * accepted turn, never from the Thread's current steward or binding owner. */
export function createThreadAuthorship(db: DatabaseSync) {
  const statement = db.prepare(`
    WITH candidate AS (
      SELECT id, thread_id, binding_id, session_id, delivery_id, seq FROM human_thread_turns
      WHERE thread_id=$thread AND binding_id=$binding AND session_id=$session AND seq=$seq
    ), admissions AS (
      SELECT t.id, r.account_id FROM candidate t JOIN human_thread_launch_receipts r
        ON r.turn_id=t.id AND r.delivery_id=t.delivery_id AND r.thread_id=t.thread_id AND r.binding_id=t.binding_id AND r.session_id=t.session_id
      UNION ALL
      SELECT t.id, i.account_id FROM candidate t JOIN human_thread_intents i
        ON i.turn_id=t.id AND i.delivery_id=t.delivery_id AND i.thread_id=t.thread_id AND i.binding_id=t.binding_id AND i.session_id=t.session_id AND i.seq=t.seq
      WHERE i.state IN ('granted','completed') OR (i.state='not-sent' AND EXISTS (
        SELECT 1 FROM managed_delivery_cancellations c JOIN message_delivery d ON d.id=c.delivery_id AND d.id=i.delivery_id AND d.session_id=i.session_id AND d.seq=i.seq
        WHERE c.thread_id=i.thread_id AND c.ordinal=i.ordinal AND d.state='cancelled' AND d.attempt=0
          AND d.dispatch_worker_id IS NULL AND d.dispatch_start_attempt_id IS NULL AND d.dispatch_attempt_id IS NULL AND d.dispatch_after_seq IS NULL))
      UNION ALL
      SELECT t.id, r.account_id FROM candidate t JOIN human_thread_turn_receipts r
        ON r.turn_id=t.id AND r.thread_id=t.thread_id
    )
    SELECT a.account_id AS accountId, u.display_name AS name, b.project_id AS projectId, t.seq, t.delivery_id AS deliveryId, t.id AS turnId
    FROM admissions a JOIN candidate t ON t.id=a.id
    JOIN human_thread_bindings b ON b.id=t.binding_id AND b.session_id=t.session_id AND b.thread_id=t.thread_id
    JOIN users u ON u.id=a.account_id
    JOIN journal j ON j.session_id=t.session_id AND j.seq=t.seq AND j.type='prompt'
    LIMIT 2`);
  function get(thread:string,binding:string,session:string,seq:number) {
    const first=openFirst(db,thread);
    if(first && first.bindingId===binding && first.sessionId===session && first.seq===seq) {
      if(first.authorKind!=='human')return null;
      const user=db.prepare('SELECT display_name FROM users WHERE id=?').get(first.accountId);
      const b=db.prepare('SELECT project_id FROM human_thread_bindings WHERE id=? AND thread_id=? AND session_id=?').get(binding,thread,session);
      return user&&b?{id:first.accountId,name:String(user.display_name),projectId:String(b.project_id),seq,deliveryId:first.deliveryId,turnId:first.turnId}:null;
    }
    if(!first && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='human_thread_open_records'").get() && db.prepare('SELECT 1 FROM human_thread_open_records WHERE thread_id=?').get(thread))return null;
    const rows=statement.all({thread,binding,session,seq});
    if(rows.length!==1)return null;
    const row=rows[0]!;
    return {id:String(row.accountId),name:String(row.name),projectId:String(row.projectId),seq:Number(row.seq),deliveryId:String(row.deliveryId),turnId:String(row.turnId)};
  }
  return { get };
}
