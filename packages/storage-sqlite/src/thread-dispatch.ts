import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { applyEvent, isUnknownOutcomeEnded, type Session, type SessionEvent } from '@agent-hub/domain';
import type { LaunchBinding, LaunchReceipt } from './thread-launch.ts';
import { toSession } from './mappers.ts';
import { inTransaction } from './tx.ts';
import { initializeThreadSteerSchema } from './thread-steer.ts';
import { createSqliteThreadAutomation } from './thread-automation.ts';

/** Authorized, frozen at submission. No runtime is created until promotion. */
export type ManagedThreadDisclosure = {mode:'only-this'|'with-history';sourceSessionId:string|null;sourceBindingId:string|null;sourceCursor:number|null;policyId:string|null;recipientScope:string;historyHash:string|null};
export type ManagedHistoryConsent = {accountId:string;threadId:string;projectId:string;workerId:string;sourceAgentId:string;sourceModel:string;targetAgentId:string;targetModel:string;policyId:string;recipientScope:string;sourceBindingId:string;sourceCursor:number};
export type ManagedThreadIntent = {
  accountId:string; threadId:string; projectId:string; messageId:string; turnId:string; deliveryId:string;
  text:string; agentId:string; model:string; disclosure:ManagedThreadDisclosure; explicitHistoryConsent:boolean; automationKey?:string;
};
export type ManagedThreadHead = Omit<ManagedThreadIntent,'explicitHistoryConsent'> & { ordinal:number; state:'queued'|'granted'|'completed'|'not-sent'; bindingId:string|null; sessionId:string|null; seq:number|null };
export type ManagedThreadEnroll = { accountId:string; projectId:string; receipt:LaunchReceipt; binding:LaunchBinding };
export type ManagedThreadPromotion = {
  threadId:string; ordinal:number; binding:LaunchBinding; candidate?:Session;
  event:Extract<SessionEvent,{kind:'prompt'}>; decoratedText:string; now:number; fence:()=>boolean; team?:boolean;
};
export interface ManagedThreadDispatch {
  enroll(input:ManagedThreadEnroll):void;
  submit(input:ManagedThreadIntent,fence:()=>boolean):{kind:'accepted'|'replay'; head:ManagedThreadHead}|{kind:'conflict'|'missing'|'limit'|'changed'};
  managed(threadId:string):boolean;
  activeBinding(threadId:string):LaunchBinding|undefined;
  originalBinding(threadId:string):LaunchBinding|undefined;
  targetBinding(threadId:string,agentId:string,model:string):LaunchBinding|undefined;
  allowsHistory(key:ManagedHistoryConsent):boolean;
  lookup(accountId:string,threadId:string,messageId:string):ManagedThreadHead|undefined;
  head(threadId:string):ManagedThreadHead|undefined;
  granted(threadId:string):ManagedThreadHead|undefined;
  notSent(threadId:string,ordinal:number,fence:()=>boolean,now?:number):boolean;
  cancelUnsent(threadId:string,ordinal:number,now:number,fence:()=>boolean):boolean;
  isTeamBinding(sessionId:string):boolean;
  candidates(limit:number,after?:string):string[];
  promote(input:ManagedThreadPromotion):{kind:'promoted';head:ManagedThreadHead}|{kind:'changed'|'blocked'|'missing'};
  allows(sessionId:string,deliveryId:string):boolean;
  ownedTurn(threadId:string,turnId:string):ManagedThreadHead|undefined;
  byDelivery(sessionId:string,deliveryId:string):ManagedThreadHead|undefined;
  automation(threadId:string,turnId:string):{key:string;allowed:boolean}|undefined;
}

export function initializeNotSentFactSchema(db:DatabaseSync):void {
  db.exec(`CREATE TABLE IF NOT EXISTS human_thread_not_sent_facts (
      thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, turn_id TEXT NOT NULL UNIQUE, message_id TEXT NOT NULL,
      account_id TEXT NOT NULL, author_name TEXT NOT NULL, binding_id TEXT NOT NULL, session_id TEXT NOT NULL,
      at INTEGER NOT NULL, reason TEXT NOT NULL CHECK(reason='author-or-environment-unavailable'),
      PRIMARY KEY(thread_id,ordinal));
    CREATE TRIGGER IF NOT EXISTS human_thread_not_sent_immutable_update BEFORE UPDATE ON human_thread_not_sent_facts BEGIN SELECT RAISE(ABORT,'immutable not-sent fact'); END;
    CREATE TRIGGER IF NOT EXISTS human_thread_not_sent_immutable_delete BEFORE DELETE ON human_thread_not_sent_facts BEGIN SELECT RAISE(ABORT,'immutable not-sent fact'); END;`);
}
/** Call after launch and delivery schema initialization. enroll is called within launch's transaction. */
export function initializeManagedThreadSchema(db:DatabaseSync):void {
  initializeThreadSteerSchema(db);
  initializeNotSentFactSchema(db);
  db.exec(`CREATE TABLE IF NOT EXISTS human_thread_managed (
    thread_id TEXT PRIMARY KEY REFERENCES human_threads(id), account_id TEXT NOT NULL, project_id TEXT NOT NULL,
    binding_id TEXT NOT NULL REFERENCES human_thread_bindings(id), turn_id TEXT NOT NULL REFERENCES human_thread_turns(id),
    session_id TEXT NOT NULL, delivery_id TEXT NOT NULL, ordinal INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS human_thread_intents (
    thread_id TEXT NOT NULL REFERENCES human_threads(id), ordinal INTEGER NOT NULL, account_id TEXT NOT NULL,
    project_id TEXT NOT NULL, message_id TEXT NOT NULL, turn_id TEXT NOT NULL UNIQUE, delivery_id TEXT NOT NULL UNIQUE,
    text TEXT NOT NULL, agent_id TEXT NOT NULL, model TEXT NOT NULL, disclosure TEXT NOT NULL, semantic_hash TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('queued','granted','completed','not-sent')), binding_id TEXT, session_id TEXT, seq INTEGER,
    PRIMARY KEY(thread_id,ordinal), UNIQUE(thread_id,account_id,message_id));
    CREATE TABLE IF NOT EXISTS human_thread_history_consent (
      account_id TEXT NOT NULL,thread_id TEXT NOT NULL,project_id TEXT NOT NULL,worker_id TEXT NOT NULL,
      source_agent_id TEXT NOT NULL,source_model TEXT NOT NULL,target_agent_id TEXT NOT NULL,target_model TEXT NOT NULL,
      policy_id TEXT NOT NULL,recipient_scope TEXT NOT NULL,source_binding_id TEXT NOT NULL,source_cursor INTEGER NOT NULL,
      PRIMARY KEY(account_id,thread_id,project_id,worker_id,source_agent_id,source_model,target_agent_id,target_model,policy_id,recipient_scope,source_binding_id,source_cursor));
    CREATE TABLE IF NOT EXISTS human_thread_team_bindings(session_id TEXT PRIMARY KEY REFERENCES sessions(id),thread_id TEXT NOT NULL REFERENCES human_threads(id));`);
  inTransaction(db,()=>{
    const schema=String(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='human_thread_intents'").get()?.sql??'');
    if(schema.includes("'not-sent'")) return;
    db.exec(`ALTER TABLE human_thread_intents RENAME TO human_thread_intents_old;
      CREATE TABLE human_thread_intents (
      thread_id TEXT NOT NULL REFERENCES human_threads(id), ordinal INTEGER NOT NULL, account_id TEXT NOT NULL,
      project_id TEXT NOT NULL, message_id TEXT NOT NULL, turn_id TEXT NOT NULL UNIQUE, delivery_id TEXT NOT NULL UNIQUE,
      text TEXT NOT NULL, agent_id TEXT NOT NULL, model TEXT NOT NULL, disclosure TEXT NOT NULL, semantic_hash TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('queued','granted','completed','not-sent')), binding_id TEXT, session_id TEXT, seq INTEGER,
      PRIMARY KEY(thread_id,ordinal), UNIQUE(thread_id,account_id,message_id));
      INSERT INTO human_thread_intents SELECT * FROM human_thread_intents_old;
      DROP TABLE human_thread_intents_old;`);
  });
}
export function createSqliteThreadDispatch(db:DatabaseSync, saveSession:(session:Session)=>void):ManagedThreadDispatch {
  initializeManagedThreadSchema(db);
  createSqliteThreadAutomation(db);
  const hash=(i:ManagedThreadIntent)=>createHash('sha256').update(JSON.stringify([i.accountId,i.threadId,i.projectId,i.messageId,i.text,i.agentId,i.model,i.disclosure.mode,i.disclosure.sourceSessionId,i.disclosure.sourceBindingId,i.disclosure.sourceCursor,i.disclosure.policyId,i.disclosure.recipientScope,i.disclosure.historyHash])).digest('hex');
  const unpack=(r:Record<string,unknown>):ManagedThreadHead=>({accountId:String(r.account_id),threadId:String(r.thread_id),projectId:String(r.project_id),messageId:String(r.message_id),turnId:String(r.turn_id),deliveryId:String(r.delivery_id),text:String(r.text),agentId:String(r.agent_id),model:String(r.model),disclosure:JSON.parse(String(r.disclosure)) as ManagedThreadDisclosure,ordinal:Number(r.ordinal),state:r.state==='queued'?'queued':r.state==='completed'?'completed':r.state==='not-sent'?'not-sent':'granted',bindingId:r.binding_id==null?null:String(r.binding_id),sessionId:r.session_id==null?null:String(r.session_id),seq:r.seq==null?null:Number(r.seq)});
  const lookup=(accountId:string,threadId:string,messageId:string)=>{const r=db.prepare('SELECT * FROM human_thread_intents WHERE account_id=? AND thread_id=? AND message_id=?').get(accountId,threadId,messageId);return r?unpack(r):undefined;};
  const head=(threadId:string)=>{const r=db.prepare("SELECT * FROM human_thread_intents WHERE thread_id=? AND state='queued' ORDER BY ordinal LIMIT 1").get(threadId);return r?unpack(r):undefined;};
  const recordNotSent=(threadId:string,ordinal:number,at:number)=>{
    const inserted=db.prepare(`INSERT INTO human_thread_not_sent_facts(thread_id,ordinal,turn_id,message_id,account_id,author_name,binding_id,session_id,at,reason)
      SELECT i.thread_id,i.ordinal,i.turn_id,i.message_id,i.account_id,u.display_name,b.id,b.session_id,?,'author-or-environment-unavailable'
      FROM human_thread_intents i JOIN human_threads h ON h.id=i.thread_id AND h.project_id=i.project_id
      JOIN human_thread_launch_receipts r ON r.thread_id=h.id AND r.account_id=h.account_id
      JOIN human_thread_bindings b ON b.id=r.binding_id AND b.thread_id=h.id AND b.session_id=r.session_id AND b.account_id=h.account_id AND b.project_id=h.project_id
      JOIN users u ON u.id=i.account_id WHERE i.thread_id=? AND i.ordinal=? AND i.state='not-sent'`).run(at,threadId,ordinal);
    if(Number(inserted.changes)!==1)throw new Error('not-sent fact source missing');
  };
  const binding=(sql:string,threadId:string):LaunchBinding|undefined=>{const r=db.prepare(sql).get(threadId);return r?{threadId:String(r.thread_id),bindingId:String(r.id),sessionId:String(r.session_id),accountId:String(r.account_id),projectId:String(r.project_id),workspaceId:String(r.workspace_id),workerId:String(r.worker_id),root:String(r.root),agentId:String(r.agent_id),model:String(r.model),options:JSON.parse(String(r.options))}:undefined;};
  const history=(k:ManagedHistoryConsent)=>!!db.prepare(`SELECT 1 FROM human_thread_history_consent WHERE account_id=? AND thread_id=? AND project_id=? AND worker_id=? AND source_agent_id=? AND source_model=? AND target_agent_id=? AND target_model=? AND policy_id=? AND recipient_scope=? AND source_binding_id=? AND source_cursor>=? LIMIT 1`).get(k.accountId,k.threadId,k.projectId,k.workerId,k.sourceAgentId,k.sourceModel,k.targetAgentId,k.targetModel,k.policyId,k.recipientScope,k.sourceBindingId,k.sourceCursor);
  function safe(grant:Record<string,unknown>):boolean {
    const cancelled=db.prepare(`SELECT 1 FROM managed_delivery_cancellations c JOIN human_thread_intents i ON i.thread_id=c.thread_id AND i.ordinal=c.ordinal
      JOIN message_delivery d ON d.id=c.delivery_id AND d.id=i.delivery_id AND d.session_id=i.session_id AND d.seq=i.seq
      JOIN human_thread_turns t ON t.id=i.turn_id AND t.thread_id=i.thread_id AND t.binding_id=i.binding_id AND t.delivery_id=d.id AND t.session_id=d.session_id AND t.seq=d.seq
      WHERE c.thread_id=? AND c.ordinal=? AND c.delivery_id=? AND i.state='not-sent' AND d.state='cancelled' AND d.attempt=0
      AND d.dispatch_worker_id IS NULL AND d.dispatch_start_attempt_id IS NULL AND d.dispatch_attempt_id IS NULL AND d.dispatch_after_seq IS NULL`).get(String(grant.thread_id),Number(grant.ordinal),String(grant.delivery_id));
    if(cancelled)return true;
    const d=db.prepare(`SELECT d.*,s.worker_id FROM message_delivery d JOIN sessions s ON s.id=d.session_id
      JOIN human_thread_turns t ON t.id=? AND t.binding_id=? AND t.thread_id=? AND t.delivery_id=d.id AND t.session_id=d.session_id AND t.seq=d.seq
      WHERE d.id=? AND d.session_id=? AND d.kind='prompt' AND d.state='delivered'`).get(String(grant.turn_id),String(grant.binding_id),String(grant.thread_id),String(grant.delivery_id),String(grant.session_id));
    if (!d || !d.dispatch_worker_id || !d.dispatch_start_attempt_id || !d.dispatch_attempt_id || d.dispatch_after_seq==null || d.worker_id!==d.dispatch_worker_id || !Number.isSafeInteger(Number(d.dispatch_after_seq)) || Number(d.dispatch_after_seq)<Number(d.seq)) return false;
    const ended=db.prepare("SELECT payload,(SELECT count(*) FROM json_each(j.payload) WHERE key IN ('kind','deliveryId','outcome')) fields FROM journal j WHERE session_id=? AND type='ended' AND seq>? AND json_valid(payload) AND json_extract(payload,'$.deliveryId')=? LIMIT 2").all(String(grant.session_id),Number(d.dispatch_after_seq),String(grant.delivery_id));
    if (ended.length!==1) return false;
    try { const e=JSON.parse(String(ended[0]!.payload)); if(Number(ended[0]!.fields)!==3||e.kind!=='ended'||!['done','failed','interrupted','stopped'].includes(e.outcome)||isUnknownOutcomeEnded(e)) return false; } catch { return false; }
    // Unknown/malformed approvals and any unresolved request fail closed, regardless of expiry.
    const approvals=db.prepare("SELECT payload FROM journal WHERE session_id=? AND type='approval' ORDER BY seq").all(String(grant.session_id));
    const pending=new Set<string>();
    for(const a of approvals) { try {const e=JSON.parse(String(a.payload)); if(e.kind!=='approval'||typeof e.id!=='string'||!e.id||!['request','resolved'].includes(e.phase)) return false; if(e.phase==='request') pending.add(e.id); else pending.delete(e.id);}catch{return false;} }
    return pending.size===0;
  }
  return {
    enroll(i) {
      if(!db.isTransaction) throw new Error('managed enrollment requires launch transaction');
      const r=i.receipt,b=i.binding;
      const exact=db.prepare(`SELECT 1 FROM human_thread_launch_receipts r JOIN human_thread_bindings b ON b.id=r.binding_id
        JOIN human_threads t ON t.id=r.thread_id WHERE r.thread_id=? AND r.binding_id=? AND r.turn_id=? AND r.session_id=? AND r.delivery_id=?
        AND r.account_id=? AND t.project_id=? AND b.session_id=r.session_id AND b.account_id=r.account_id AND b.project_id=t.project_id
        AND (SELECT count(*) FROM human_thread_bindings x WHERE x.thread_id=t.id)=1 AND (SELECT count(*) FROM human_thread_turns x WHERE x.thread_id=t.id)=1`).get(r.threadId,r.bindingId,r.turnId,r.sessionId,r.deliveryId,i.accountId,i.projectId);
      if(!exact || b.threadId!==r.threadId||b.bindingId!==r.bindingId||b.sessionId!==r.sessionId||b.accountId!==i.accountId||b.projectId!==i.projectId || db.prepare("SELECT 1 FROM message_delivery WHERE session_id=? AND id<>? AND kind='prompt' AND state IN ('queued','sending','undelivered')").get(r.sessionId,r.deliveryId)) throw new Error('invalid managed thread enrollment');
      db.prepare('INSERT INTO human_thread_managed VALUES(?,?,?,?,?,?,?,0)').run(r.threadId,i.accountId,i.projectId,r.bindingId,r.turnId,r.sessionId,r.deliveryId);
    },
    submit(i,fence) {return inTransaction(db,()=>{
      if(!fence())return {kind:'changed'};
      const m=db.prepare('SELECT * FROM human_thread_managed WHERE thread_id=? AND project_id=?').get(i.threadId,i.projectId); if(!m)return {kind:'missing'};
      if(i.automationKey&&!db.prepare(`SELECT 1 FROM thread_automation_occurrences o JOIN thread_automations s ON s.id=o.schedule_id AND s.thread_id=o.thread_id WHERE o.key=? AND o.thread_id=? AND o.actor_id=? AND o.state='pending' AND o.revision=s.revision AND s.enabled=1 AND s.prompt=? AND s.agent_id=? AND s.model=?`).get(i.automationKey,i.threadId,i.accountId,i.text,i.agentId,i.model))return {kind:'changed'};
      if(i.automationKey&&i.disclosure.mode!=='only-this')return {kind:'changed'};
      const fields=[i.accountId,i.threadId,i.projectId,i.messageId,i.turnId,i.deliveryId,i.agentId,i.model];
      const d=i.disclosure;
      if(fields.some(x=>typeof x!=='string'||!x||Buffer.byteLength(x)>256)||typeof i.text!=='string'||!i.text.trim()||Buffer.byteLength(i.text)>65536||!d||!['only-this','with-history'].includes(d.mode)||typeof d.recipientScope!=='string'||!d.recipientScope||Buffer.byteLength(d.recipientScope)>256||!(d.policyId===null||(typeof d.policyId==='string'&&Buffer.byteLength(d.policyId)<=256)))return {kind:'limit'};
      if(d.mode==='only-this' ? d.historyHash!==null : typeof d.historyHash!=='string'||! /^[0-9a-f]{64}$/.test(d.historyHash))return {kind:'conflict'};
      const old=db.prepare('SELECT * FROM human_thread_intents WHERE thread_id=? AND account_id=? AND message_id=?').get(i.threadId,i.accountId,i.messageId);
      if(old)return String(old.semantic_hash)===hash(i)?{kind:'replay',head:unpack(old)}:{kind:'conflict'};
      if(db.prepare('SELECT 1 FROM human_thread_launch_receipts WHERE thread_id=? AND command_id=?').get(i.threadId,i.messageId))return {kind:'conflict'};
      if(db.prepare('SELECT 1 FROM human_thread_steer_receipts WHERE thread_id=? AND message_id=?').get(i.threadId,i.messageId))return {kind:'conflict'};
      if(db.prepare('SELECT 1 FROM human_thread_intents WHERE turn_id=? OR delivery_id=?').get(i.turnId,i.deliveryId)||db.prepare('SELECT 1 FROM human_thread_turns WHERE id=? OR delivery_id=?').get(i.turnId,i.deliveryId))return {kind:'conflict'};
      if(d.mode==='only-this' && (d.sourceSessionId!==null||d.sourceBindingId!==null||d.sourceCursor!==null))return {kind:'conflict'};
      const source=d.mode==='with-history'?db.prepare('SELECT b.* FROM human_thread_bindings b JOIN sessions s ON s.id=b.session_id WHERE b.thread_id=? AND b.id=? AND b.session_id=? AND b.account_id=? AND b.project_id=? AND s.last_seq>=?').get(i.threadId,d.sourceBindingId,d.sourceSessionId,String(m.account_id),i.projectId,Number(d.sourceCursor)):undefined;
      if(d.mode==='with-history' && (!source||d.sourceSessionId!==m.session_id||d.sourceBindingId!==m.binding_id||typeof d.policyId!=='string'||!d.policyId||!Number.isSafeInteger(d.sourceCursor)||Number(d.sourceCursor)<0))return {kind:'conflict'};
      if(d.mode==='only-this'&&i.explicitHistoryConsent)return {kind:'conflict'};
      if(source&&!i.explicitHistoryConsent&&!history({accountId:i.accountId,threadId:i.threadId,projectId:i.projectId,workerId:String(source.worker_id),sourceAgentId:String(source.agent_id),sourceModel:String(source.model),targetAgentId:i.agentId,targetModel:i.model,policyId:d.policyId!,recipientScope:d.recipientScope,sourceBindingId:String(d.sourceBindingId),sourceCursor:Number(d.sourceCursor)}))return {kind:'conflict'};
      const n=db.prepare('SELECT count(*) n,coalesce(max(ordinal),0) last FROM human_thread_intents WHERE thread_id=?').get(i.threadId)!;
      if(Number(n.n)>=1000)return {kind:'limit'};
      const ordinal=Number(n.last)+1;
      db.prepare("INSERT INTO human_thread_intents VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'queued',NULL,NULL,NULL)").run(i.threadId,ordinal,i.accountId,i.projectId,i.messageId,i.turnId,i.deliveryId,i.text,i.agentId,i.model,JSON.stringify(d),hash(i));
      if(i.automationKey) {
        db.prepare('INSERT INTO thread_automation_deliveries VALUES(?,?,?,?)').run(i.automationKey,i.threadId,i.turnId,i.deliveryId);
        db.prepare("UPDATE thread_automation_occurrences SET state='accepted',receipt=? WHERE key=? AND state='pending'").run(JSON.stringify({threadId:i.threadId,turnId:i.turnId,deliveryId:i.deliveryId}),i.automationKey);
      }
      if(source&&i.explicitHistoryConsent) db.prepare('INSERT OR IGNORE INTO human_thread_history_consent VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(i.accountId,i.threadId,i.projectId,String(source.worker_id),String(source.agent_id),String(source.model),i.agentId,i.model,d.policyId!,d.recipientScope,String(d.sourceBindingId),Number(d.sourceCursor));
      return {kind:'accepted',head:lookup(i.accountId,i.threadId,i.messageId)!};
    });},
    managed(threadId) {return !!db.prepare('SELECT 1 FROM human_thread_managed WHERE thread_id=?').get(threadId);},
    activeBinding(threadId) {return binding('SELECT b.* FROM human_thread_managed m JOIN human_thread_bindings b ON b.id=m.binding_id AND b.thread_id=m.thread_id WHERE m.thread_id=?',threadId);},
    originalBinding(threadId) {return binding('SELECT b.* FROM human_thread_managed m JOIN human_thread_launch_receipts r ON r.thread_id=m.thread_id JOIN human_thread_bindings b ON b.id=r.binding_id AND b.thread_id=m.thread_id WHERE m.thread_id=?',threadId);},
    targetBinding(threadId,agentId,model) {const rows=db.prepare(`SELECT b.* FROM human_thread_managed m JOIN human_thread_launch_receipts r ON r.thread_id=m.thread_id JOIN human_thread_bindings o ON o.id=r.binding_id JOIN human_thread_bindings b ON b.thread_id=m.thread_id AND b.account_id=m.account_id AND b.project_id=m.project_id AND b.worker_id=o.worker_id AND b.workspace_id=o.workspace_id AND b.root=o.root WHERE m.thread_id=? AND b.agent_id=? AND b.model=? LIMIT 2`).all(threadId,agentId,model);return rows.length===1?binding('SELECT * FROM human_thread_bindings WHERE id=?',String(rows[0]!.id)):undefined;},
    allowsHistory:history,
    lookup,head,
    granted(threadId) {const r=db.prepare("SELECT i.* FROM human_thread_managed m JOIN human_thread_intents i ON i.thread_id=m.thread_id AND i.ordinal=m.ordinal AND i.delivery_id=m.delivery_id WHERE m.thread_id=? AND i.state='granted'").get(threadId);return r?unpack(r):undefined;},
    isTeamBinding(sessionId) {return !!db.prepare('SELECT 1 FROM human_thread_team_bindings WHERE session_id=?').get(sessionId);},
    notSent(threadId,ordinal,fence,now=Date.now()) {return inTransaction(db,()=>{
      if(!fence()) return false;
      const h=head(threadId); if(!h||h.ordinal!==ordinal||h.bindingId!==null||h.sessionId!==null||h.seq!==null) return false;
      if(db.prepare('SELECT 1 FROM message_delivery WHERE id=?').get(h.deliveryId)||db.prepare('SELECT 1 FROM human_thread_turns WHERE id=? OR delivery_id=?').get(h.turnId,h.deliveryId)) return false;
      if(Number(db.prepare("UPDATE human_thread_intents SET state='not-sent' WHERE thread_id=? AND ordinal=? AND state='queued'").run(threadId,ordinal).changes)!==1)return false;
      recordNotSent(threadId,ordinal,now); return true;
    });},
    cancelUnsent(threadId,ordinal,now,fence) {return inTransaction(db,()=>{
      if(!fence())return false;
      const row=db.prepare(`SELECT i.* FROM human_thread_managed m JOIN human_thread_intents i ON i.thread_id=m.thread_id AND i.ordinal=m.ordinal AND i.delivery_id=m.delivery_id AND i.turn_id=m.turn_id AND i.binding_id=m.binding_id AND i.session_id=m.session_id
        JOIN human_thread_turns t ON t.id=i.turn_id AND t.thread_id=i.thread_id AND t.binding_id=i.binding_id AND t.delivery_id=i.delivery_id AND t.session_id=i.session_id AND t.seq=i.seq
        WHERE m.thread_id=? AND m.ordinal=? AND i.state='granted'`).get(threadId,ordinal);
      if(!row)return false;
      const n=db.prepare(`UPDATE message_delivery SET state='cancelled',next_at=NULL,last_error=?,updated_at=? WHERE id=? AND session_id=? AND seq=? AND kind='prompt' AND state IN ('queued','undelivered') AND attempt=0
        AND dispatch_worker_id IS NULL AND dispatch_start_attempt_id IS NULL AND dispatch_attempt_id IS NULL AND dispatch_after_seq IS NULL
        AND NOT EXISTS (SELECT 1 FROM journal j WHERE j.session_id=message_delivery.session_id AND j.type='ended' AND CASE WHEN json_valid(j.payload) THEN json_extract(j.payload,'$.deliveryId')=message_delivery.id ELSE 1 END)
        AND NOT EXISTS (SELECT 1 FROM message_delivery e WHERE e.session_id=message_delivery.session_id AND e.kind='prompt' AND e.state IN ('queued','sending','undelivered') AND (e.created_at<message_delivery.created_at OR (e.created_at=message_delivery.created_at AND e.seq<message_delivery.seq) OR (e.created_at=message_delivery.created_at AND e.seq=message_delivery.seq AND e.id<message_delivery.id)))
        AND NOT EXISTS (SELECT 1 FROM message_delivery e WHERE e.session_id=message_delivery.session_id AND e.kind='prompt' AND e.state='sending' AND e.id<>message_delivery.id)`).run('作者权限或团队执行环境已撤销，未发送',now,String(row.delivery_id),String(row.session_id),Number(row.seq));
      if(Number(n.changes)!==1)return false;
      db.prepare('INSERT INTO managed_delivery_cancellations VALUES(?,?,?)').run(String(row.delivery_id),threadId,ordinal);
      db.prepare("UPDATE human_thread_intents SET state='not-sent' WHERE thread_id=? AND ordinal=? AND state='granted'").run(threadId,ordinal);
      recordNotSent(threadId,ordinal,now);
      return true;
    });},
    candidates(limit,after='') {if(!Number.isSafeInteger(limit)||limit<1||limit>1000)return []; return (db.prepare(`SELECT DISTINCT i.thread_id FROM human_thread_intents i LEFT JOIN message_delivery d ON d.id=i.delivery_id WHERE i.thread_id>? AND (i.state='queued' OR (i.state='granted' AND d.state IN ('queued','undelivered') AND d.attempt=0 AND d.dispatch_worker_id IS NULL AND d.dispatch_start_attempt_id IS NULL AND d.dispatch_attempt_id IS NULL AND d.dispatch_after_seq IS NULL)) ORDER BY i.thread_id LIMIT ?`).all(after,limit) as {thread_id:string}[]).map(r=>r.thread_id);},
    allows(sessionId,deliveryId) {return !!db.prepare('SELECT 1 FROM human_thread_managed WHERE session_id=? AND delivery_id=?').get(sessionId,deliveryId);},
    ownedTurn(threadId,turnId) {const r=db.prepare('SELECT * FROM human_thread_intents WHERE thread_id=? AND turn_id=?').get(threadId,turnId);return r?unpack(r):undefined;},
    byDelivery(sessionId,deliveryId) {const r=db.prepare("SELECT * FROM human_thread_intents WHERE session_id=? AND delivery_id=? AND state IN ('granted','completed')").get(sessionId,deliveryId);return r?unpack(r):undefined;},
    automation(threadId,turnId) {const r=db.prepare(`SELECT o.key,(o.state='accepted' AND s.enabled=1 AND s.revision=o.revision AND NOT EXISTS(SELECT 1 FROM thread_automation_fences f WHERE f.occurrence_key=o.key)) allowed FROM thread_automation_deliveries p JOIN thread_automation_occurrences o ON o.key=p.occurrence_key AND o.thread_id=p.thread_id JOIN thread_automations s ON s.id=o.schedule_id AND s.thread_id=o.thread_id WHERE p.thread_id=? AND p.turn_id=?`).get(threadId,turnId);return r?{key:String(r.key),allowed:Number(r.allowed)===1}:undefined;},
    promote(i) {return inTransaction(db,()=>{
      if(!i.fence())return {kind:'changed'};
      const m=db.prepare('SELECT * FROM human_thread_managed WHERE thread_id=?').get(i.threadId), h=head(i.threadId);
      if(!m||!h)return {kind:'missing'}; if(h.ordinal!==i.ordinal)return {kind:'changed'};
      if(typeof i.decoratedText!=='string'||Buffer.byteLength(i.decoratedText)>131072 || (h.disclosure.mode==='only-this' ? h.disclosure.historyHash!==null||i.decoratedText!==h.text : typeof h.disclosure.historyHash!=='string'||! /^[0-9a-f]{64}$/.test(h.disclosure.historyHash)||createHash('sha256').update(i.decoratedText).digest('hex')!==h.disclosure.historyHash))return {kind:'changed'};
      if(!safe(m))return {kind:'blocked'};
      const b=i.binding;
      const original=binding('SELECT b.* FROM human_thread_launch_receipts r JOIN human_thread_bindings b ON b.id=r.binding_id WHERE r.thread_id=?',i.threadId);
      const active=binding('SELECT b.* FROM human_thread_managed m JOIN human_thread_bindings b ON b.id=m.binding_id AND b.thread_id=m.thread_id WHERE m.thread_id=?',i.threadId);
      if(!original||!active||active.sessionId!==m.session_id||active.accountId!==m.account_id||active.projectId!==h.projectId||b.workspaceId!==original.workspaceId||b.workerId!==original.workerId||b.root!==original.root||active.workspaceId!==original.workspaceId||active.workerId!==original.workerId||active.root!==original.root)return {kind:'changed'};
      if(b.threadId!==i.threadId||b.accountId!==m.account_id||b.projectId!==h.projectId||b.agentId!==h.agentId||b.model!==h.model||Object.keys(b.options).length!==0)return {kind:'changed'};
      let s:Session;
      const existing=db.prepare('SELECT * FROM human_thread_bindings WHERE id=? AND thread_id=?').get(b.bindingId,i.threadId);
      if(existing) {
        if(i.team&&!db.prepare('SELECT 1 FROM human_thread_team_bindings WHERE session_id=? AND thread_id=?').get(b.sessionId,i.threadId))return {kind:'changed'};
        if(h.disclosure.mode==='only-this'&&(active.agentId!==h.agentId||active.model!==h.model))return {kind:'changed'};
        if(existing.session_id!==b.sessionId||existing.account_id!==b.accountId||existing.project_id!==b.projectId||existing.worker_id!==b.workerId||existing.workspace_id!==b.workspaceId||existing.root!==b.root||existing.agent_id!==b.agentId||existing.model!==b.model||existing.options!==JSON.stringify(b.options)||i.candidate)return {kind:'changed'};
        const row=db.prepare('SELECT * FROM sessions WHERE id=?').get(b.sessionId);if(!row)return {kind:'changed'};s=toSession(row);
      } else {
        const c=i.candidate;if(!c||c.id!==b.sessionId||c.origin.kind!=='derive'||c.kind==='side'||c.lastSeq!==0||c.turn!==0||c.taskId!==null||c.botId||c.groupId||c.parentSessionId||c.agentSessionRef||c.createdBy!==h.accountId||c.originProjectId!==b.projectId||c.workspaceId!==b.workspaceId||c.workerId!==b.workerId||c.agentId!==b.agentId||c.model!==b.model||Object.keys(c.options).length!==0||db.prepare('SELECT 1 FROM sessions WHERE id=?').get(c.id))return {kind:'changed'};
        saveSession(c); db.prepare('INSERT INTO human_thread_bindings VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(b.bindingId,b.threadId,b.sessionId,b.accountId,b.projectId,b.workspaceId,b.workerId,b.root,b.agentId,b.model,JSON.stringify(b.options));
        if(i.team) db.prepare('INSERT INTO human_thread_team_bindings VALUES(?,?)').run(b.sessionId,i.threadId);
        s=c;
      }
      const automation=db.prepare(`SELECT o.state,s.enabled,s.revision,o.revision occurrence_revision FROM thread_automation_deliveries p JOIN thread_automation_occurrences o ON o.key=p.occurrence_key AND o.thread_id=p.thread_id JOIN thread_automations s ON s.id=o.schedule_id AND s.thread_id=o.thread_id WHERE p.thread_id=? AND p.turn_id=? AND p.delivery_id=?`).get(h.threadId,h.turnId,h.deliveryId);
      if(automation&&(automation.state!=='accepted'||Number(automation.enabled)!==1||automation.revision!==automation.occurrence_revision))return {kind:'changed'};
      if(i.event.text!==h.text||i.event.clientMessageId!==h.messageId||(automation?i.event.promptActor!=='system'||!!i.event.author:i.event.promptActor!=='account'||i.event.author?.id!==h.accountId))throw new Error('invalid managed prompt');
      if(db.prepare("SELECT 1 FROM message_delivery WHERE session_id=? AND kind='prompt' AND state IN ('queued','sending','undelivered')").get(s.id))throw new Error('target session has pending delivery');
      const next=applyEvent(s,i.event,i.now);
      db.prepare('INSERT INTO journal(session_id,seq,type,payload,at,turn) VALUES(?,?,?,?,?,?)').run(s.id,next.lastSeq,'prompt',JSON.stringify(i.event),i.now,next.turn);
      db.prepare('UPDATE sessions SET last_seq=?,turn=?,updated_at=?,status=? WHERE id=?').run(next.lastSeq,next.turn,i.now,next.status,s.id);
      db.prepare("INSERT INTO message_delivery(id,session_id,seq,kind,payload,state,attempt,next_at,created_at,updated_at) VALUES(?,?,?,'prompt',?,'queued',0,?,?,?)").run(h.deliveryId,s.id,next.lastSeq,JSON.stringify({text:i.decoratedText,parts:[]}),i.now,i.now,i.now);
      db.prepare('INSERT INTO human_thread_turns VALUES(?,?,?,?,?,?)').run(h.turnId,i.threadId,b.bindingId,s.id,h.deliveryId,next.lastSeq);
      db.prepare("UPDATE human_thread_intents SET state='completed' WHERE thread_id=? AND state='granted'").run(i.threadId);
      db.prepare("UPDATE human_thread_intents SET state='granted',binding_id=?,session_id=?,seq=? WHERE thread_id=? AND ordinal=? AND state='queued'").run(b.bindingId,s.id,next.lastSeq,i.threadId,h.ordinal);
      db.prepare('UPDATE human_thread_managed SET binding_id=?,turn_id=?,session_id=?,delivery_id=?,ordinal=? WHERE thread_id=?').run(b.bindingId,h.turnId,s.id,h.deliveryId,h.ordinal,i.threadId);
      return {kind:'promoted',head:lookup(h.accountId,h.threadId,h.messageId)!};
    });}
  };
}
