import { asProjectId, asSessionId, authorizeProject, authorizeSession, type Deps, type Principal } from '@agent-hub/domain';
import type { SqliteStore, createSqliteThreadTurns } from '@agent-hub/storage-sqlite';
import type { ThreadEventsService, ThreadEventAuthority } from './thread-events.ts';
import { loadActor } from './role-session.ts';

export type ThreadTurnTiming = { active?: {turnId:string; startedAt:number}; latestCompleted?: {turnId:string; startedAt:number; endedAt:number; cursor?:number} };

/** Read-only; events performs the Thread ACL (including independent invitations). */
export function createThreadTurnTimingService(
  deps: Pick<Deps,'access'|'projects'|'sessions'|'now'>,
  store: Pick<SqliteStore, 'db'|'users'|'access'>,
  events: ThreadEventsService,
  turns: Pick<ReturnType<typeof createSqliteThreadTurns>, 'byThread'>,
  collaboration?: ThreadEventAuthority
) {
  async function allowed(principal:Principal|null,threadId:string,b:NonNullable<ReturnType<typeof turns.byThread>>) {
    if(!principal || principal.via || !deps.access || !await events.events(principal,threadId,0,1)) return false;
    const owner=store.db.prepare('SELECT account_id,project_id FROM human_threads WHERE id=?').get(threadId);
    if(!owner || owner.account_id!==b.accountId || owner.project_id!==b.projectId) return false;
    const actor=await loadActor(store.users,store.access,principal.user.id,'thread-timing');
    const project=await deps.projects.byId(asProjectId(b.projectId));
    const session=await deps.sessions.byId(asSessionId(b.sessionId));
    if(!actor || !project || project.deletedAt!=null || !session || session.originProjectId!==b.projectId) return false;
    const enrolled=collaboration?.enrolled(threadId)??false;
    const grant=collaboration?.access(actor.user.id,threadId)??null;
    if(enrolled!==!!grant || (enrolled && (!collaboration?.canonical(threadId) || !grant?.canRead || grant.projectId!==project.id || grant.teamId!==project.teamId || grant.audience!=='project'))) return false;
    if(!enrolled && (!(await authorizeProject(deps.access,actor,project,'session.read')).ok || !(await authorizeSession(deps.access,actor,project,session,'session.read')).ok)) return false;
    return (actor.grants??[]).every(g=>g.expiresAt==null || g.expiresAt>deps.now());
  }
  return { async read(principal:Principal|null, threadId:string):Promise<ThreadTurnTiming|null> {
    const binding=turns.byThread(threadId);
    if (!binding || binding.threadId!==threadId || !await allowed(principal,threadId,binding)) return null;
    let result:ThreadTurnTiming={};
    let completedSeq:number|undefined;
    try {
      // Bind all evidence to the current canonical binding. SQL filters completed history
      // before the two-row ambiguity limit; queued admissions are not execution proof.
      const base=`SELECT t.id turn_id,t.seq,d.state,d.dispatch_after_seq,r.started_at,e.ended_at,s.status,
          ((EXISTS(SELECT 1 FROM human_thread_managed m WHERE m.thread_id=t.thread_id AND m.binding_id=t.binding_id AND m.session_id=t.session_id AND m.turn_id=t.id AND m.delivery_id=t.delivery_id))
            OR NOT EXISTS(SELECT 1 FROM human_thread_managed m WHERE m.thread_id=t.thread_id)) current_turn
        FROM human_thread_turns t
        JOIN human_thread_bindings b ON b.id=t.binding_id AND b.thread_id=t.thread_id AND b.session_id=t.session_id
        JOIN sessions s ON s.id=t.session_id AND s.origin_project_id=b.project_id
        JOIN journal p ON p.session_id=t.session_id AND p.seq=t.seq AND p.type='prompt'
        JOIN message_delivery d ON d.id=t.delivery_id AND d.session_id=t.session_id AND d.seq=t.seq AND d.kind='prompt'
        JOIN turn_started_receipts r ON r.delivery_id=d.id AND r.session_id=d.session_id AND r.worker_id=d.dispatch_worker_id
          AND r.start_attempt_id=d.dispatch_start_attempt_id AND r.dispatch_attempt_id=d.dispatch_attempt_id AND r.worker_id=s.worker_id
        LEFT JOIN turn_ended_observations e ON e.delivery_id=r.delivery_id AND e.session_id=r.session_id AND e.worker_id=r.worker_id
          AND e.start_attempt_id=r.start_attempt_id AND e.dispatch_attempt_id=r.dispatch_attempt_id
        WHERE t.thread_id=? AND t.binding_id=? AND t.session_id=? AND b.account_id=? AND b.project_id=?
          AND d.state IN ('sending','delivered') AND d.dispatch_after_seq>=d.seq AND r.started_at>=d.created_at
          AND (EXISTS(SELECT 1 FROM human_thread_launch_receipts x WHERE x.account_id=b.account_id AND x.thread_id=t.thread_id AND x.binding_id=t.binding_id AND x.turn_id=t.id AND x.session_id=t.session_id AND x.delivery_id=t.delivery_id)
            OR EXISTS(SELECT 1 FROM human_thread_turn_receipts x WHERE x.account_id=b.account_id AND x.thread_id=t.thread_id AND x.turn_id=t.id)
             OR EXISTS(SELECT 1 FROM human_thread_intents x WHERE x.thread_id=t.thread_id AND x.project_id=b.project_id AND x.turn_id=t.id AND x.binding_id=t.binding_id AND x.session_id=t.session_id AND x.delivery_id=t.delivery_id AND x.seq=t.seq AND x.state IN ('granted','completed')))`;
      const args=[threadId,binding.bindingId,binding.sessionId,binding.accountId,binding.projectId] as const;
      const deliveryId="CASE WHEN json_valid(j.payload) THEN json_extract(j.payload,'$.deliveryId') END";
      const active=store.db.prepare(`SELECT * FROM (${base}) q WHERE q.current_turn=1 AND q.status='running' AND q.ended_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM journal j WHERE j.session_id=? AND j.type='ended' AND j.seq>q.dispatch_after_seq
          AND (${deliveryId} IS NULL OR ${deliveryId}=(SELECT delivery_id FROM human_thread_turns WHERE id=q.turn_id))) LIMIT 2`).all(...args,binding.sessionId);
      if(active.length===1) {
        const start=Number(active[0]!.started_at), id=String(active[0]!.turn_id);
        if(Number.isSafeInteger(start) && start>=0 && /^[\w.:-]{1,128}$/.test(id)) result.active={turnId:id,startedAt:start};
      }
      const completed=store.db.prepare(`SELECT q.turn_id,q.started_at,q.ended_at,j.seq end_seq FROM (${base}) q
        JOIN human_thread_turns t ON t.id=q.turn_id
        JOIN journal j ON j.session_id=t.session_id AND j.type='ended' AND j.seq>q.dispatch_after_seq
          AND CASE WHEN json_valid(j.payload) THEN json_extract(j.payload,'$.deliveryId')=t.delivery_id ELSE 0 END
        WHERE q.ended_at IS NOT NULL AND typeof(q.ended_at)='integer' AND typeof(q.started_at)='integer' AND q.started_at>=0 AND q.ended_at>=q.started_at
          AND (SELECT count(*) FROM json_each(j.payload) WHERE key IN ('kind','deliveryId','outcome'))=3
          AND json_extract(j.payload,'$.kind')='ended' AND json_extract(j.payload,'$.outcome') IN ('done','failed','interrupted','stopped')
          AND NOT EXISTS(SELECT 1 FROM json_each(j.payload) WHERE key='outcomeUnknown')
          AND NOT (json_extract(j.payload,'$.outcome')='interrupted' AND COALESCE(instr(json_extract(j.payload,'$.reason'),'outcome_unknown'),0)>0)
          AND NOT EXISTS(SELECT 1 FROM journal duplicate WHERE duplicate.session_id=t.session_id AND duplicate.type='ended' AND duplicate.seq>q.dispatch_after_seq AND duplicate.seq<>j.seq
            AND CASE WHEN json_valid(duplicate.payload) THEN json_extract(duplicate.payload,'$.deliveryId')=t.delivery_id ELSE 0 END)
        ORDER BY q.ended_at DESC,t.seq DESC LIMIT 1`).get(...args);
      if(completed) {
        const start=Number(completed.started_at), end=Number(completed.ended_at), id=String(completed.turn_id);
        if(Number.isSafeInteger(start) && Number.isSafeInteger(end) && /^[\w.:-]{1,128}$/.test(id)) {
          completedSeq=Number(completed.end_seq); result.latestCompleted={turnId:id,startedAt:start,endedAt:end};
        }
      }
    } catch { result={}; }
    if(result.latestCompleted && completedSeq!==undefined && Number.isSafeInteger(completedSeq)) {
      try {
        const matches=store.db.prepare(`SELECT c.cursor FROM human_thread_events e
          JOIN human_thread_event_clock c ON c.thread_id=e.thread_id AND c.journal_cursor=e.cursor AND c.message_id IS NULL
          WHERE e.thread_id=? AND e.binding_id=? AND e.session_id=? AND e.seq=? LIMIT 2`).all(threadId,binding.bindingId,binding.sessionId,completedSeq);
        const cursor=matches.length===1 ? Number(matches[0]!.cursor) : 0;
        if(Number.isSafeInteger(cursor) && cursor>0) {
          // Ask the actual timeline to authorize this exact historical event, not just the current binding.
          const page=await events.events(principal,threadId,cursor-1,1);
          const event=page?.events[0];
          if(event?.cursor===cursor && event.bindingId===binding.bindingId && event.sessionId===binding.sessionId && event.sourceSeq===completedSeq && event.event.kind==='ended') result.latestCompleted.cursor=cursor;
        }
      } catch { /* A missing, ambiguous or inaccessible timeline entry has no cursor. */ }
    }
    // The timestamps and turn ID are historical data too, not just the cursor.
    if (result.latestCompleted && result.latestCompleted.cursor === undefined) delete result.latestCompleted;
    const again=turns.byThread(threadId);
    if (!again || JSON.stringify(again)!==JSON.stringify(binding) || !await allowed(principal,threadId,again)) return null;
    return result;
  }};
}
export type ThreadTurnTimingService=ReturnType<typeof createThreadTurnTimingService>;
