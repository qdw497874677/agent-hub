import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { openFirstEvidence } from './thread-open.ts';

/** Read-only provenance: never returns the source or history itself. */
export function hasPortableFork(db:DatabaseSync,threadId:string):boolean {
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='human_thread_fork_context'").get())return false;
  const first=openFirstEvidence(db,threadId);
  if(!first)return false;
  const row=db.prepare(`SELECT f.scope_hash,f.frozen,f.target,f.payload_hash,o.account_id,o.project_id,o.source_session_id,o.source_thread_id,o.worker_id,o.workspace_id,o.root,o.agent_id,o.model
    FROM human_thread_fork_context f JOIN human_thread_open_records o ON o.thread_id=f.thread_id
    WHERE f.thread_id=? AND f.state='portable' AND f.native_ref IS NULL AND o.context_kind='fork'`).get(threadId);
  if(!row||typeof row.payload_hash!=='string'||!/^[a-f0-9]{64}$/.test(row.payload_hash)||createHash('sha256').update(first.deliveryText).digest('hex')!==row.payload_hash)return false;
  try {
    const frozen=JSON.parse(String(row.frozen)), target=JSON.parse(String(row.target)), s=frozen.source, b=frozen.boundary;
    const id=(v:unknown)=>typeof v==='string'&&v.length>0&&Buffer.byteLength(v)<=512&&!/[\x00-\x1f\x7f]/.test(v);
    if(![s.projectId,s.sessionId,s.ownerId,s.workerId,s.workspaceId,s.root,s.agentId,s.model,b.deliveryId,target.threadId,target.ownerId,target.projectId,target.workerId,target.workspaceId,target.agentId,target.model].every(id)
      ||(s.threadId!==undefined&&!id(s.threadId))||(s.bindingId!==undefined&&!id(s.bindingId))
      ||s.sessionId!==b.sessionId||s.projectId!==target.projectId||s.workerId!==target.workerId||s.workspaceId!==target.workspaceId
      ||!Number.isSafeInteger(b.turn)||b.turn<1||!Number.isSafeInteger(b.promptSeq)||b.promptSeq<1||!Number.isSafeInteger(b.endedSeq)||b.endedSeq<=b.promptSeq||!['done','failed','stopped','interrupted'].includes(b.outcome)
      ||target.threadId!==threadId||target.ownerId!==row.account_id||target.projectId!==row.project_id||target.workerId!==row.worker_id||target.workspaceId!==row.workspace_id||target.agentId!==row.agent_id||target.model!==row.model
      ||s.ownerId!==row.account_id||s.sessionId!==row.source_session_id||(s.threadId??null)!==row.source_thread_id||s.root!==row.root)return false;
    const scope=[s.projectId,s.threadId??null,s.bindingId??null,s.sessionId,s.ownerId,s.workerId,s.workspaceId,s.root,s.agentId,s.model,b.sessionId,b.turn,b.promptSeq,b.endedSeq,b.deliveryId,b.outcome,target.threadId,target.ownerId,target.projectId,target.workerId,target.workspaceId,target.agentId,target.model];
    return createHash('sha256').update(JSON.stringify(scope)).digest('hex')===row.scope_hash;
  } catch {return false;}
}
