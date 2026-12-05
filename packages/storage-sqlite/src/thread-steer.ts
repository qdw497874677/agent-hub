import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { asSessionId, type ThreadSteerTarget } from '@agent-hub/domain';
import { inTransaction } from './tx.ts';

export type ThreadSteerReceipt={threadId:string;messageId:string;turnId:string;state:'accepted'|'not_sent'|'unknown'};
type Target=ThreadSteerTarget & {turnId:string};
type Claim={accountId:string;threadId:string;messageId:string;text:string;target:Target};
export function initializeThreadSteerSchema(db:DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS human_thread_steer_receipts (
    thread_id TEXT NOT NULL,account_id TEXT NOT NULL,message_id TEXT NOT NULL,turn_id TEXT NOT NULL,
    semantic_hash TEXT NOT NULL,target TEXT NOT NULL,text TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('unknown','accepted','not_sent')),created_at INTEGER NOT NULL,
    PRIMARY KEY(thread_id,message_id));
    CREATE TABLE IF NOT EXISTS human_thread_steer_facts (
    thread_id TEXT NOT NULL,message_id TEXT NOT NULL,turn_id TEXT NOT NULL,session_id TEXT NOT NULL,text TEXT NOT NULL,accepted_at INTEGER NOT NULL,
    PRIMARY KEY(thread_id,message_id));`);
}
export function createSqliteThreadSteer(db:DatabaseSync) {
  initializeThreadSteerSchema(db);
  const digest=(i:Claim)=>createHash('sha256').update(JSON.stringify([i.accountId,i.threadId,i.messageId,i.text,i.target])).digest('hex');
  const receipt=(r:Record<string,unknown>):ThreadSteerReceipt=>({threadId:String(r.thread_id),messageId:String(r.message_id),turnId:String(r.turn_id),state:r.state as ThreadSteerReceipt['state']});
  const lookup=(accountId:string,threadId:string,messageId:string)=>{const r=db.prepare('SELECT * FROM human_thread_steer_receipts WHERE account_id=? AND thread_id=? AND message_id=?').get(accountId,threadId,messageId);return r?{receipt:receipt(r),hash:String(r.semantic_hash),target:JSON.parse(String(r.target)) as Target}:null;};
  function target(accountId:string,threadId:string):Target|null {
    const r=db.prepare(`SELECT m.turn_id,m.session_id,m.delivery_id,b.worker_id,b.agent_id,b.model,d.dispatch_worker_id,d.dispatch_start_attempt_id,d.dispatch_attempt_id,d.dispatch_after_seq
      FROM human_thread_managed m JOIN human_thread_bindings b ON b.id=m.binding_id AND b.thread_id=m.thread_id AND b.account_id=m.account_id AND b.project_id=m.project_id AND b.session_id=m.session_id
      JOIN human_thread_turns t ON t.id=m.turn_id AND t.thread_id=m.thread_id AND t.binding_id=m.binding_id AND t.session_id=m.session_id AND t.delivery_id=m.delivery_id
      JOIN sessions s ON s.id=m.session_id AND s.worker_id=b.worker_id AND s.origin_project_id=m.project_id AND s.status='running'
      JOIN message_delivery d ON d.id=m.delivery_id AND d.session_id=m.session_id AND d.seq=t.seq AND d.kind='prompt' AND d.state='sending'
      WHERE m.thread_id=? AND (
        (SELECT count(*) FROM human_thread_intents i WHERE i.thread_id=m.thread_id AND i.ordinal=m.ordinal AND i.turn_id=m.turn_id AND i.binding_id=m.binding_id AND i.session_id=m.session_id AND i.delivery_id=m.delivery_id AND i.seq=t.seq AND i.state='granted' AND i.account_id=?)=1
        OR (m.ordinal=0 AND NOT EXISTS(SELECT 1 FROM human_thread_intents i WHERE i.thread_id=m.thread_id AND i.turn_id=m.turn_id) AND EXISTS(SELECT 1 FROM human_thread_launch_receipts r WHERE r.thread_id=m.thread_id AND r.turn_id=m.turn_id AND r.binding_id=m.binding_id AND r.session_id=m.session_id AND r.delivery_id=m.delivery_id AND r.account_id=?)))
      AND d.dispatch_worker_id=b.worker_id AND d.dispatch_start_attempt_id IS NOT NULL AND d.dispatch_start_attempt_id<>'' AND d.dispatch_attempt_id IS NOT NULL AND d.dispatch_attempt_id<>'' AND d.dispatch_after_seq>=d.seq
      AND NOT EXISTS(SELECT 1 FROM journal j WHERE j.session_id=m.session_id AND j.type='ended' AND j.seq>d.dispatch_after_seq AND json_valid(j.payload) AND json_extract(j.payload,'$.kind')='ended' AND json_extract(j.payload,'$.deliveryId')=d.id AND json_extract(j.payload,'$.outcome') IN ('done','failed','interrupted','stopped'))`).get(threadId,accountId,accountId);
    if(!r)return null;
    return {turnId:String(r.turn_id),sessionId:asSessionId(String(r.session_id)),workerId:String(r.worker_id),startAttemptId:String(r.dispatch_start_attempt_id),dispatchAttemptId:String(r.dispatch_attempt_id),deliveryId:String(r.delivery_id),agentId:String(r.agent_id),model:String(r.model)};
  }
  return {target,lookup,
    claim(i:Claim,now:number,fence:()=>boolean) {return inTransaction(db,()=>{
      if(!fence())return {kind:'changed' as const};
      const old=lookup(i.accountId,i.threadId,i.messageId);
      if(old)return old.hash===digest(i)?{kind:'replay' as const,receipt:old.receipt}:{kind:'conflict' as const};
      const legacyTable=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='human_thread_turn_receipts'").get();
      if(db.prepare('SELECT 1 FROM human_thread_launch_receipts WHERE thread_id=? AND command_id=?').get(i.threadId,i.messageId)||db.prepare('SELECT 1 FROM human_thread_intents WHERE thread_id=? AND message_id=?').get(i.threadId,i.messageId)||(legacyTable&&db.prepare('SELECT 1 FROM human_thread_turn_receipts WHERE thread_id=? AND message_id=?').get(i.threadId,i.messageId)))return {kind:'conflict' as const};
      const current=target(i.accountId,i.threadId);if(!current||JSON.stringify(current)!==JSON.stringify(i.target))return {kind:'changed' as const};
      if(Number(db.prepare('SELECT count(*) n FROM human_thread_steer_receipts WHERE thread_id=?').get(i.threadId)!.n)>=1000)return {kind:'limit' as const};
      db.prepare("INSERT INTO human_thread_steer_receipts VALUES(?,?,?,?,?,?,?,'unknown',?)").run(i.threadId,i.accountId,i.messageId,i.target.turnId,digest(i),JSON.stringify(i.target),i.text,now);
      return {kind:'claimed' as const,receipt:lookup(i.accountId,i.threadId,i.messageId)!.receipt};
    });},
    finish(i:Claim,state:'accepted'|'not_sent',now:number) {return inTransaction(db,()=>{
      const old=lookup(i.accountId,i.threadId,i.messageId);if(!old||old.hash!==digest(i)||old.receipt.state!=='unknown')return old?.receipt??null;
      db.prepare('UPDATE human_thread_steer_receipts SET state=? WHERE thread_id=? AND message_id=? AND state=\'unknown\'').run(state,i.threadId,i.messageId);
      if(state==='accepted')db.prepare('INSERT INTO human_thread_steer_facts VALUES(?,?,?,?,?,?)').run(i.threadId,i.messageId,i.target.turnId,i.target.sessionId,i.text,now);
      return lookup(i.accountId,i.threadId,i.messageId)!.receipt;
    });}
  };
}
export type ThreadSteerStore=ReturnType<typeof createSqliteThreadSteer>;
