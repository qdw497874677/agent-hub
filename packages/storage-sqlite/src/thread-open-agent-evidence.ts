import type { DatabaseSync } from 'node:sqlite';
import { createThreadAuthorship } from './thread-authorship.ts';

/** Read-only evidence; initialize the normal Thread, delivery, collaboration and tool schemas first. */
export function createThreadOpenAgentEvidence(db:DatabaseSync) {
  const authors=createThreadAuthorship(db);
  const version=()=>{const r=db.prepare('SELECT total_changes() AS local,data_version AS external FROM pragma_data_version').get()!;return `${r.local}:${r.external}`;};
  function binding(sessionId:string) {
    const rows=db.prepare(`SELECT b.thread_id AS threadId,b.id AS bindingId,b.session_id AS sessionId,b.account_id AS accountId,b.project_id AS projectId,b.workspace_id AS workspaceId,b.worker_id AS workerId,b.root,b.agent_id AS agentId,b.model,b.options
      FROM human_thread_bindings b JOIN human_threads t ON t.id=b.thread_id AND t.account_id=b.account_id AND t.project_id=b.project_id
      JOIN sessions s ON s.id=b.session_id AND s.origin_project_id=b.project_id AND s.created_by=b.account_id AND s.workspace_id=b.workspace_id AND s.worker_id=b.worker_id AND s.agent_id=b.agent_id AND s.model=b.model AND s.task_id IS NULL AND s.bot_id IS NULL AND s.group_id IS NULL
      WHERE b.session_id=? AND NOT EXISTS(SELECT 1 FROM human_thread_collaboration c WHERE c.thread_id=b.thread_id)
      AND NOT EXISTS(SELECT 1 FROM workspace_delegation w WHERE w.execution_session_id=b.session_id) LIMIT 2`).all(sessionId);
    if(rows.length!==1)return null;
    const r=rows[0]!; try {return {...r,options:JSON.parse(String(r.options))} as {threadId:string;bindingId:string;sessionId:string;accountId:string;projectId:string;workspaceId:string;workerId:string;root:string;agentId:string;model:string;options:Record<string,string>};} catch{return null;}
  }
  function active(sessionId:string) {
    const b=binding(sessionId);if(!b)return null;
    const rows=db.prepare(`SELECT id,seq,dispatch_worker_id AS workerId,dispatch_start_attempt_id AS startAttemptId,dispatch_attempt_id AS dispatchAttemptId,dispatch_after_seq AS afterSeq FROM message_delivery WHERE session_id=? AND kind='prompt' AND state='sending' LIMIT 2`).all(sessionId);
    if(rows.length!==1)return null;
    const r=rows[0]!; if(!r.workerId||!r.startAttemptId||!r.dispatchAttemptId||r.afterSeq===null||r.workerId!==b.workerId)return null;
    const a=authors.get(b.threadId,b.bindingId,sessionId,Number(r.seq));
    if(!a||a.id!==b.accountId||a.projectId!==b.projectId||a.deliveryId!==r.id)return null;
    const j=db.prepare("SELECT payload FROM journal WHERE session_id=? AND seq=? AND type='prompt'").get(sessionId,Number(r.seq));
    try {const e=JSON.parse(String(j?.payload));if(e.kind!=='prompt'||e.promptActor!=='account'||e.author?.id!==a.id||e.messageSource!==undefined||e.handoff!==undefined)return null;} catch{return null;}
    return {binding:b,turnId:a.turnId,deliveryId:a.deliveryId,workerId:String(r.workerId),startAttemptId:String(r.startAttemptId),dispatchAttemptId:String(r.dispatchAttemptId)};
  }
  function grant(id:string) {
    const r=db.prepare('SELECT * FROM tool_grants WHERE id=?').get(id);if(!r)return null;
    try {return {id:String(r.id),tokenHash:String(r.token_hash),sessionId:String(r.session_id),workerId:r.worker_id===null?null:String(r.worker_id),taskId:String(r.task_id),scopes:JSON.parse(String(r.scopes)) as string[],actor:JSON.parse(String(r.actor)) as {userId:string|null;via:string},expiresAt:Number(r.expires_at),revokedAt:r.revoked_at};}catch{return null;}
  }
  function receipt(accountId:string,sessionId:string,grantId:string,key:string) {
    const rows=db.prepare(`SELECT r.actor_scope AS scope,r.thread_id AS threadId,r.project_id AS projectId FROM human_thread_open_records r JOIN human_threads t ON t.id=r.thread_id AND t.account_id=r.account_id AND t.project_id=r.project_id WHERE r.account_id=? AND r.source_kind='session' AND r.source_id=? AND r.source_session_id=? AND r.request_key=? LIMIT 20`).all(accountId,sessionId,sessionId,key);
    const matches=rows.flatMap(r=>{try {const a=JSON.parse(String(r.scope));return Array.isArray(a)&&a.length===5&&a[0]==='agent'&&a[1]===sessionId&&typeof a[2]==='string'&&a[2]&&typeof a[3]==='string'&&a[3]&&a[4]===grantId?[{turnId:a[2] as string,deliveryId:a[3] as string,threadId:String(r.threadId),projectId:String(r.projectId)}]:[];}catch{return [];}});
    return rows.length<20 && matches.length===1?matches[0]!:null;
  }
  function hasReceipt(accountId:string,sessionId:string,turnId:string,deliveryId:string,grantId:string) {
    const scope=JSON.stringify(['agent',sessionId,turnId,deliveryId,grantId]);
    return !!db.prepare("SELECT 1 FROM human_thread_open_records WHERE account_id=? AND source_kind='session' AND source_id=? AND source_session_id=? AND actor_scope=? LIMIT 1").get(accountId,sessionId,sessionId,scope);
  }
  return {version,binding,active,grant,receipt,hasReceipt};
}
