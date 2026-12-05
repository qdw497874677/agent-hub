import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { applyEvent, type Session, type SessionEvent } from '@agent-hub/domain';
import { createSqliteThreadForkRecords } from './thread-fork-records.ts';

/** Authenticated caller metadata, not a permission grant. */
export type FirstPrincipal = {id:string;email:string;name:string;role:string;teamId:string|null};
type Actor = {kind:'human'} | {kind:'agent';sourceSessionId:string;sourceTurnId:string;sourceDeliveryId:string;grantId:string};
type Input = {session:Session;threadId:string;bindingId:string;turnId:string;deliveryId:string;accountId:string;projectId:string;workspaceId:string;workerId:string;root:string;agentId:string;model:string;options:Record<string,string>;event:Extract<SessionEvent,{kind:'prompt'}>;deliveryText:string;now:number;principal:FirstPrincipal;actor:Actor;source?:{sessionId:string;threadId:string|null;context:'fresh'|'fork'}};

/** Called only inside an admission transaction after its distinct authorization and replay checks. */
export function writeThreadFirst(db:DatabaseSync,saveSession:(session:Session)=>void,input:Input) {
  if (!db.isTransaction || input.principal.id!==input.accountId || input.session.createdBy!==input.accountId) throw new Error('first execution principal mismatch');
  let parent: {sessionId:string;atSeq?:number}|null=input.source?{sessionId:input.source.sessionId}:null;
  if (input.source?.context==='fork') {
    const r=createSqliteThreadForkRecords(db).read(input.threadId);
    if (!r || r.frozen.source.sessionId!==input.source.sessionId || (r.frozen.source.threadId??null)!==input.source.threadId || r.frozen.source.ownerId!==input.accountId || r.target.ownerId!==input.accountId || r.target.projectId!==input.projectId || r.target.workerId!==input.workerId || r.target.workspaceId!==input.workspaceId || r.target.agentId!==input.agentId || r.target.model!==input.model) throw new Error('first execution fork evidence mismatch');
    parent={sessionId:r.frozen.source.sessionId,atSeq:r.frozen.boundary.endedSeq};
  }
  if (input.actor.kind==='agent' && (!parent || parent.sessionId!==input.actor.sourceSessionId)) throw new Error('first execution agent source mismatch');
  const s=input.session, provenanceId=randomUUID(), auditId=randomUUID();
  saveSession(s);
  db.prepare('INSERT INTO human_thread_bindings VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(input.bindingId,input.threadId,s.id,input.accountId,input.projectId,input.workspaceId,input.workerId,input.root,input.agentId,input.model,JSON.stringify(input.options));
  const next=applyEvent(s,input.event,input.now);
  db.prepare('INSERT INTO journal(session_id,seq,type,payload,at,turn) VALUES(?,?,?,?,?,?)').run(s.id,next.lastSeq,'prompt',JSON.stringify(input.event),input.now,next.turn);
  db.prepare('UPDATE sessions SET last_seq=?,turn=?,updated_at=?,status=? WHERE id=?').run(next.lastSeq,next.turn,input.now,next.status,s.id);
  db.prepare(`INSERT INTO message_delivery(id,session_id,seq,kind,payload,state,attempt,next_at,created_at,updated_at) VALUES(?,?,?,'prompt',?,'queued',0,?,?,?)`).run(input.deliveryId,s.id,next.lastSeq,JSON.stringify({text:input.deliveryText,parts:[]}),input.now,input.now,input.now);
  db.prepare('INSERT INTO human_thread_turns VALUES(?,?,?,?,?,?)').run(input.turnId,input.threadId,input.bindingId,s.id,input.deliveryId,next.lastSeq);
  const agent=input.actor.kind==='agent'?input.actor:null, via=input.source?.context==='fork'?'fork':'web';
  const authority={role:input.principal.role,...(agent?{grantId:agent.grantId,sourceTurnId:agent.sourceTurnId,sourceDeliveryId:agent.sourceDeliveryId,ownerId:input.accountId}:{})};
  db.prepare(`INSERT INTO session_provenance(session_id,id,task_id,actor_kind,actor_id,actor_name,via,parent_session,parent_seq,authority,backfilled,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,0,?)`).run(s.id,provenanceId,s.taskId??'',agent?'agent':'user',agent?agent.sourceSessionId:input.accountId,agent?'Agent':input.principal.name,via,parent?.sessionId??null,parent?.atSeq??null,JSON.stringify(authority),input.now);
  db.prepare(`INSERT INTO audit_log(id,actor_id,actor_email,action,target,detail,at,ip,team_id) VALUES(?,?,?,'session.created',?,?,?,NULL,?)`).run(auditId,input.accountId,input.principal.email,s.id,`来历 ${provenanceId} · ${via}${parent?` · 来自 ${parent.sessionId}`:''}`,input.now,input.principal.teamId);
  return next;
}
