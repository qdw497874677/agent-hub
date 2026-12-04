import type { DatabaseSync } from 'node:sqlite';

/** Exact original admitted turn lookup; multiple matches are never actionable. */
export function createSqliteThreadApprovalTurnLookup(db:DatabaseSync) {
  const query=db.prepare(`SELECT t.thread_id AS threadId,t.binding_id AS bindingId,t.id AS turnId
    FROM human_thread_turns t
    JOIN human_thread_bindings b ON b.id=t.binding_id AND b.thread_id=t.thread_id AND b.session_id=t.session_id
    JOIN human_threads h ON h.id=b.thread_id AND h.account_id=b.account_id AND h.project_id=b.project_id
    WHERE t.session_id=? AND t.delivery_id=? LIMIT 2`);
  return (sessionId:string,deliveryId:string):{threadId:string;bindingId:string;turnId:string}|null => {
    if (!/^[a-zA-Z0-9_.:-]{1,128}$/.test(sessionId) || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(deliveryId)) return null;
    const rows=query.all(sessionId,deliveryId);
    if (rows.length!==1) return null;
    const row=rows[0]!;
    if (typeof row.threadId!=='string' || typeof row.bindingId!=='string' || typeof row.turnId!=='string') return null;
    return {threadId:row.threadId,bindingId:row.bindingId,turnId:row.turnId};
  };
}
