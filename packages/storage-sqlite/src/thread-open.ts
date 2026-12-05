import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { applyEvent, type Session, type SessionEvent } from '@agent-hub/domain';
import { inTransaction } from './tx.ts';

export type OpenSource = {kind:'thread'|'session'; id:string};
export type EmptyThreadCreation = {
  accountId:string; actorScope:string; requestKey:string; source:OpenSource; sourceSessionId:string; sourceThreadId:string|null;
  threadId:string; projectId:string; workspaceId:string; workerId:string; root:string;
  agentId:string; model:string; position:'topLevel'|'child'; contextKind?:'fresh'|'fork'; title?:string;
  semanticHash:string; now:number; fence:()=>boolean; commit?:()=>boolean;
};
export type ExplicitThreadRecord = Omit<EmptyThreadCreation,'fence'|'now'|'commit'> & {createdAt:number;parentThreadId:string|null};
export type FirstAuthor = {kind:'human';id:string}|{kind:'agent';id:string;sourceSessionId:string;sourceTurnId:string;sourceDeliveryId:string;grantId:string};
export type FirstAdmission = {threadId:string;accountId:string;bindingId:string;session:Session;turnId:string;deliveryId:string;messageId:string;text:string;deliveryText?:string;author:FirstAuthor;event:Extract<SessionEvent,{kind:'prompt'}>;now:number;fence:()=>boolean;commit?:()=>boolean};
export type PendingFirstIntent = {messageId:string;text:string;author:Extract<FirstAuthor,{kind:'agent'}>};
export const firstSemantics=(messageId:string,text:string,author:FirstAuthor)=>createHash('sha256').update(JSON.stringify([messageId,text,author])).digest('hex');
export type AgentOpenLimits={maxDepth:number;maxSourceConcurrent:number;maxAccountConcurrent:number;maxPerTurn:number};
export const DEFAULT_AGENT_OPEN_LIMITS:Readonly<AgentOpenLimits>=Object.freeze({maxDepth:4,maxSourceConcurrent:4,maxAccountConcurrent:16,maxPerTurn:4});

export function openFirstEvidence(db:DatabaseSync,threadId:string) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='thread_open_first'").get()) return null;
    const r=db.prepare(`SELECT f.*,o.actor_scope,o.source_kind,o.source_id,o.source_session_id AS open_source_session,o.context_kind,j.payload AS event_payload,d.payload AS delivery_payload FROM thread_open_first f JOIN human_thread_open_records o ON o.thread_id=f.thread_id AND o.account_id=f.account_id
      JOIN human_threads h ON h.id=o.thread_id AND h.account_id=o.account_id AND h.project_id=o.project_id
      JOIN human_thread_bindings b ON b.id=f.binding_id AND b.thread_id=f.thread_id AND b.session_id=f.session_id AND b.account_id=f.account_id AND b.project_id=o.project_id AND b.workspace_id=o.workspace_id AND b.worker_id=o.worker_id AND b.root=o.root AND b.agent_id=o.agent_id AND b.model=o.model
      JOIN sessions s ON s.id=f.session_id AND s.created_by=f.account_id AND s.origin_project_id=o.project_id AND s.workspace_id=o.workspace_id AND s.worker_id=o.worker_id AND s.agent_id=o.agent_id AND s.model=o.model AND s.task_id IS NULL AND s.bot_id IS NULL AND s.group_id IS NULL
      JOIN human_thread_turns t ON t.id=f.turn_id AND t.thread_id=f.thread_id AND t.binding_id=f.binding_id AND t.session_id=f.session_id AND t.delivery_id=f.delivery_id AND t.seq=f.seq
      JOIN message_delivery d ON d.id=f.delivery_id AND d.session_id=f.session_id AND d.seq=f.seq AND d.kind='prompt'
      JOIN journal j ON j.session_id=f.session_id AND j.seq=f.seq AND j.type='prompt' WHERE f.thread_id=?
      AND ((o.source_kind='thread' AND o.source_id=o.source_thread_id) OR (o.source_kind='session' AND o.source_id=o.source_session_id))
      AND NOT EXISTS(SELECT 1 FROM human_thread_bindings b2 WHERE b2.thread_id=f.thread_id AND b2.id<>f.binding_id)
      AND NOT EXISTS(SELECT 1 FROM human_thread_launch_receipts lr WHERE lr.thread_id=f.thread_id)`).get(threadId);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='human_thread_managed'").get() && db.prepare('SELECT 1 FROM human_thread_managed WHERE thread_id=?').get(threadId)) return null;
    if (!r || Number(r.seq)!==1 || r.author_id!==r.account_id || (r.author_kind!=='human' && r.author_kind!=='agent')) return null;
    try {
      const event=JSON.parse(String(r.event_payload)), delivery=JSON.parse(String(r.delivery_payload));
      if (r.context_kind!=='fork' && r.context_kind!=='fresh') return null;
      const author:FirstAuthor=r.author_kind==='human'?{kind:'human',id:String(r.author_id)}:{kind:'agent',id:String(r.author_id),sourceSessionId:String(r.source_session_id),sourceTurnId:String(r.source_turn_id),sourceDeliveryId:String(r.source_delivery_id),grantId:String(r.grant_id)};
      if (author.kind==='human' ? (r.source_session_id!==null||r.source_turn_id!==null||r.source_delivery_id!==null||r.grant_id!==null) : (!r.source_session_id||!r.source_turn_id||!r.source_delivery_id||!r.grant_id||r.source_kind!=='session'||r.source_id!==author.sourceSessionId||r.open_source_session!==author.sourceSessionId)) return null;
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='thread_open_pending_first'").get()) {
        const pending=db.prepare('SELECT * FROM thread_open_pending_first WHERE thread_id=?').get(threadId);
        if (pending && (author.kind!=='agent' || r.context_kind!=='fork' || pending.author_id!==author.id || pending.source_session_id!==author.sourceSessionId || pending.source_turn_id!==author.sourceTurnId || pending.source_delivery_id!==author.sourceDeliveryId || pending.grant_id!==author.grantId || pending.message_id!==r.message_id || pending.text!==event.text || pending.semantic_hash!==r.semantic_hash || r.actor_scope!==JSON.stringify(['agent',author.sourceSessionId,author.sourceTurnId,author.sourceDeliveryId,author.grantId]))) return null;
      }
      if (event.kind!=='prompt' || typeof event.text!=='string' || event.clientMessageId!==r.message_id || typeof delivery.text!=='string' || createHash('sha256').update(delivery.text).digest('hex')!==r.delivery_hash || !Array.isArray(delivery.parts) || delivery.parts.length ||
          (r.context_kind==='fresh' && delivery.text!==event.text) || (author.kind==='human'?(event.promptActor!=='account'||event.author?.id!==author.id):(event.promptActor!=='system'||event.author!=null)) || firstSemantics(String(r.message_id),event.text,author)!==r.semantic_hash) return null;
    } catch { return null; }
    return {threadId:String(r.thread_id),accountId:String(r.account_id),bindingId:String(r.binding_id),sessionId:String(r.session_id),turnId:String(r.turn_id),deliveryId:String(r.delivery_id),seq:Number(r.seq),messageId:String(r.message_id),semanticHash:String(r.semantic_hash),text:JSON.parse(String(r.event_payload)).text as string,deliveryText:JSON.parse(String(r.delivery_payload)).text as string,authorKind:String(r.author_kind),authorId:String(r.author_id),sourceSessionId:r.source_session_id==null?null:String(r.source_session_id),sourceTurnId:r.source_turn_id==null?null:String(r.source_turn_id),sourceDeliveryId:r.source_delivery_id==null?null:String(r.source_delivery_id),grantId:r.grant_id==null?null:String(r.grant_id)};
  }

/** Separate evidence for explicit creation; it is never a legacy launch receipt. */
export function createSqliteThreadOpen(db:DatabaseSync,saveSession?:(session:Session)=>void,limits:Readonly<AgentOpenLimits>=DEFAULT_AGENT_OPEN_LIMITS) {
  db.exec(`CREATE TABLE IF NOT EXISTS human_thread_open_records (
    thread_id TEXT PRIMARY KEY REFERENCES human_threads(id), account_id TEXT NOT NULL,
    actor_scope TEXT NOT NULL, request_key TEXT NOT NULL, source_kind TEXT NOT NULL CHECK(source_kind IN ('thread','session')),
    source_id TEXT NOT NULL, source_session_id TEXT NOT NULL, source_thread_id TEXT, project_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL, worker_id TEXT NOT NULL, root TEXT NOT NULL,
    agent_id TEXT NOT NULL, model TEXT NOT NULL, position TEXT NOT NULL CHECK(position IN ('topLevel','child')),
    parent_thread_id TEXT REFERENCES human_threads(id), title TEXT, semantic_hash TEXT NOT NULL, created_at INTEGER NOT NULL, context_kind TEXT NOT NULL DEFAULT 'fresh' CHECK(context_kind IN ('fresh','fork')),
    UNIQUE(account_id,actor_scope,source_kind,source_id,request_key),
    CHECK((position='topLevel' AND parent_thread_id IS NULL) OR (position='child' AND parent_thread_id IS NOT NULL AND parent_thread_id=source_thread_id))
  );
  CREATE TABLE IF NOT EXISTS thread_open_first (
    thread_id TEXT PRIMARY KEY REFERENCES human_threads(id), account_id TEXT NOT NULL,
    binding_id TEXT NOT NULL UNIQUE REFERENCES human_thread_bindings(id), session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id),
    turn_id TEXT NOT NULL UNIQUE REFERENCES human_thread_turns(id), delivery_id TEXT NOT NULL UNIQUE,
    seq INTEGER NOT NULL, message_id TEXT NOT NULL, semantic_hash TEXT NOT NULL, delivery_hash TEXT NOT NULL,
    author_kind TEXT NOT NULL CHECK(author_kind IN ('human','agent')), author_id TEXT NOT NULL,
    source_session_id TEXT, source_turn_id TEXT, source_delivery_id TEXT, grant_id TEXT,
    CHECK((author_kind='human' AND source_session_id IS NULL AND source_turn_id IS NULL AND source_delivery_id IS NULL AND grant_id IS NULL) OR
      (author_kind='agent' AND source_session_id IS NOT NULL AND source_turn_id IS NOT NULL AND source_delivery_id IS NOT NULL AND grant_id IS NOT NULL))
  );
  CREATE TABLE IF NOT EXISTS thread_open_agent_quota (
    thread_id TEXT PRIMARY KEY REFERENCES human_thread_open_records(thread_id), account_id TEXT NOT NULL,
    source_session_id TEXT NOT NULL, source_thread_id TEXT, source_turn_id TEXT NOT NULL, source_delivery_id TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS thread_open_pending_first (
    thread_id TEXT PRIMARY KEY REFERENCES human_thread_open_records(thread_id), message_id TEXT NOT NULL, text TEXT NOT NULL,
    author_id TEXT NOT NULL, source_session_id TEXT NOT NULL, source_turn_id TEXT NOT NULL, source_delivery_id TEXT NOT NULL, grant_id TEXT NOT NULL,
    semantic_hash TEXT NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS thread_open_pending_first_immutable_update BEFORE UPDATE ON thread_open_pending_first BEGIN SELECT RAISE(ABORT,'immutable pending first'); END;
  CREATE TRIGGER IF NOT EXISTS thread_open_pending_first_immutable_delete BEFORE DELETE ON thread_open_pending_first BEGIN SELECT RAISE(ABORT,'immutable pending first'); END;
  CREATE INDEX IF NOT EXISTS thread_open_agent_quota_account ON thread_open_agent_quota(account_id,thread_id);
  CREATE INDEX IF NOT EXISTS thread_open_agent_quota_source ON thread_open_agent_quota(account_id,source_session_id,thread_id);
  CREATE INDEX IF NOT EXISTS thread_open_agent_quota_parent ON thread_open_agent_quota(account_id,source_thread_id,thread_id);
  CREATE INDEX IF NOT EXISTS thread_open_agent_quota_turn ON thread_open_agent_quota(account_id,source_session_id,source_turn_id,source_delivery_id,thread_id);
  CREATE INDEX IF NOT EXISTS thread_open_agent_records_account ON human_thread_open_records(account_id,thread_id) WHERE actor_scope<>'human';
  CREATE TRIGGER IF NOT EXISTS thread_open_agent_quota_immutable_update BEFORE UPDATE ON thread_open_agent_quota BEGIN SELECT RAISE(ABORT,'immutable agent quota'); END;
  CREATE TRIGGER IF NOT EXISTS thread_open_agent_quota_immutable_delete BEFORE DELETE ON thread_open_agent_quota BEGIN SELECT RAISE(ABORT,'immutable agent quota'); END;
  CREATE TRIGGER IF NOT EXISTS thread_open_first_immutable_update BEFORE UPDATE ON thread_open_first BEGIN SELECT RAISE(ABORT,'immutable first turn'); END;
  CREATE TRIGGER IF NOT EXISTS thread_open_first_immutable_delete BEFORE DELETE ON thread_open_first BEGIN SELECT RAISE(ABORT,'immutable first turn'); END;
  CREATE TRIGGER IF NOT EXISTS human_thread_open_records_immutable_update BEFORE UPDATE ON human_thread_open_records BEGIN SELECT RAISE(ABORT,'immutable thread open record'); END;
  CREATE TRIGGER IF NOT EXISTS human_thread_open_records_immutable_delete BEFORE DELETE ON human_thread_open_records BEGIN SELECT RAISE(ABORT,'immutable thread open record'); END;`);
  function map(row:Record<string,unknown>|undefined):ExplicitThreadRecord|null {
    if (!row) return null;
    return {threadId:String(row.thread_id),accountId:String(row.account_id),actorScope:String(row.actor_scope),requestKey:String(row.request_key),
      source:{kind:row.source_kind as OpenSource['kind'],id:String(row.source_id)},sourceSessionId:String(row.source_session_id),sourceThreadId:row.source_thread_id==null?null:String(row.source_thread_id),
      projectId:String(row.project_id),workspaceId:String(row.workspace_id),workerId:String(row.worker_id),root:String(row.root),
      agentId:String(row.agent_id),model:String(row.model),position:row.position as ExplicitThreadRecord['position'],
      parentThreadId:row.parent_thread_id==null?null:String(row.parent_thread_id),...(row.title==null?{}:{title:String(row.title)}),
      semanticHash:String(row.semantic_hash),createdAt:Number(row.created_at),contextKind:row.context_kind==='fork'?'fork':'fresh'};
  }
  function find(accountId:string,actorScope:string,source:OpenSource,requestKey:string) {
    return map(db.prepare(`SELECT r.* FROM human_thread_open_records r JOIN human_threads t
      ON t.id=r.thread_id AND t.account_id=r.account_id AND t.project_id=r.project_id
      WHERE r.account_id=? AND r.actor_scope=? AND r.source_kind=? AND r.source_id=? AND r.request_key=?`).get(accountId,actorScope,source.kind,source.id,requestKey));
  }
  function byThread(threadId:string) {
    return map(db.prepare(`SELECT r.* FROM human_thread_open_records r JOIN human_threads t
      ON t.id=r.thread_id AND t.account_id=r.account_id AND t.project_id=r.project_id WHERE r.thread_id=?`).get(threadId));
  }
  const first=(threadId:string)=>openFirstEvidence(db,threadId);
  const hasPending=(threadId:string)=>!!db.prepare('SELECT 1 FROM thread_open_pending_first WHERE thread_id=?').get(threadId);
  function pending(threadId:string):PendingFirstIntent|null {
    const r=db.prepare('SELECT * FROM thread_open_pending_first WHERE thread_id=?').get(threadId), o=byThread(threadId);
    if (!r || !o || o.contextKind!=='fork' || o.source.kind!=='session' || o.accountId!==r.author_id || o.requestKey!==r.message_id || o.source.id!==r.source_session_id) return null;
    const author:PendingFirstIntent['author']={kind:'agent',id:String(r.author_id),sourceSessionId:String(r.source_session_id),sourceTurnId:String(r.source_turn_id),sourceDeliveryId:String(r.source_delivery_id),grantId:String(r.grant_id)};
    const messageId=String(r.message_id),text=String(r.text);
    if (!text.trim() || text.length>32000 || o.actorScope!==JSON.stringify(['agent',author.sourceSessionId,author.sourceTurnId,author.sourceDeliveryId,author.grantId]) || firstSemantics(messageId,text,author)!==r.semantic_hash) return null;
    return {messageId,text,author};
  }
  function admitFirst(input:FirstAdmission,checked=false) {
    if (!checked && !input.fence()) return {kind:'changed' as const};
    const old=first(input.threadId);
    const hash=firstSemantics(input.messageId,input.text,input.author);
    if (hasPending(input.threadId)) { const intent=pending(input.threadId); if (!intent || firstSemantics(intent.messageId,intent.text,intent.author)!==hash) return {kind:'conflict' as const}; }
    if (old) return old.semanticHash===hash?{kind:'replay' as const,receipt:old}:{kind:'conflict' as const};
    if (db.prepare('SELECT 1 FROM thread_open_first WHERE thread_id=?').get(input.threadId)) return {kind:'conflict' as const};
    const o=byThread(input.threadId), s=input.session;
    if (!o || o.accountId!==input.accountId || s.lastSeq!==0 || s.taskId!==null || s.botId || s.groupId || s.createdBy!==input.accountId ||
        s.originProjectId!==o.projectId || s.workspaceId!==o.workspaceId || s.workerId!==o.workerId || s.agentId!==o.agentId || s.model!==o.model ||
        db.prepare('SELECT 1 FROM sessions WHERE id=?').get(s.id) || db.prepare('SELECT 1 FROM human_thread_bindings WHERE thread_id=?').get(o.threadId) ||
        input.author.id!==input.accountId || input.event.text!==input.text || input.event.clientMessageId!==input.messageId ||
         (input.author.kind!=='human' && input.author.kind!=='agent') || (input.author.kind==='human' ? input.event.promptActor!=='account'||input.event.author?.id!==input.accountId : o.source.kind!=='session'||o.source.id!==input.author.sourceSessionId||input.event.promptActor!=='system'||!!input.event.author) || !saveSession) return {kind:'conflict' as const};
    saveSession(s);
    db.prepare('INSERT INTO human_thread_bindings VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(input.bindingId,o.threadId,s.id,o.accountId,o.projectId,o.workspaceId,o.workerId,o.root,o.agentId,o.model,JSON.stringify({}));
    const next=applyEvent(s,input.event,input.now);
    db.prepare('INSERT INTO journal(session_id,seq,type,payload,at,turn) VALUES(?,?,?,?,?,?)').run(s.id,next.lastSeq,'prompt',JSON.stringify(input.event),input.now,next.turn);
    db.prepare('UPDATE sessions SET last_seq=?,turn=?,updated_at=?,status=? WHERE id=?').run(next.lastSeq,next.turn,input.now,next.status,s.id);
    const deliveryText=input.deliveryText??input.text;
    db.prepare(`INSERT INTO message_delivery(id,session_id,seq,kind,payload,state,attempt,next_at,created_at,updated_at) VALUES(?,?,?,'prompt',?,'queued',0,?,?,?)`).run(input.deliveryId,s.id,next.lastSeq,JSON.stringify({text:deliveryText,parts:[]}),input.now,input.now,input.now);
    db.prepare('INSERT INTO human_thread_turns VALUES(?,?,?,?,?,?)').run(input.turnId,o.threadId,input.bindingId,s.id,input.deliveryId,next.lastSeq);
    const a=input.author;
    db.prepare('INSERT INTO thread_open_first VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(o.threadId,o.accountId,input.bindingId,s.id,input.turnId,input.deliveryId,next.lastSeq,input.messageId,hash,createHash('sha256').update(deliveryText).digest('hex'),a.kind,a.id,a.kind==='agent'?a.sourceSessionId:null,a.kind==='agent'?a.sourceTurnId:null,a.kind==='agent'?a.sourceDeliveryId:null,a.kind==='agent'?a.grantId:null);
    return {kind:'accepted' as const,receipt:first(o.threadId)!,event:input.event,status:next.status,seq:next.lastSeq};
  }
  function createEmpty(input:EmptyThreadCreation) {
      if (!input.fence()) return {kind:'changed' as const};
      const prior=find(input.accountId,input.actorScope,input.source,input.requestKey);
      if (prior) return prior.semanticHash===input.semanticHash ? {kind:'replay' as const,record:prior} : {kind:'conflict' as const};
      if ((input.source.kind==='thread' && input.source.id!==input.sourceThreadId) || (input.source.kind==='session' && input.source.id!==input.sourceSessionId)) return {kind:'conflict' as const};
      if (input.position==='child') {
        if (!input.sourceThreadId || !db.prepare('SELECT 1 FROM human_threads WHERE id=? AND project_id=?').get(input.sourceThreadId,input.projectId)) return {kind:'conflict' as const};
      }
      let agent:null|{turn:string;delivery:string}=null;
      if (input.actorScope!=='human') {
        let scope:unknown;
        try { scope=JSON.parse(input.actorScope); } catch { return {kind:'conflict' as const}; }
        if (!Array.isArray(scope) || scope.length!==5 || scope[0]!=='agent' || scope.slice(1).some(x=>typeof x!=='string'||!x) || input.source.kind!=='session' || scope[1]!==input.sourceSessionId || input.source.id!==scope[1] || !limits ||
            ![limits.maxDepth,limits.maxSourceConcurrent,limits.maxAccountConcurrent,limits.maxPerTurn].every(n=>Number.isSafeInteger(n)&&n>0&&n<=1000)) return {kind:'conflict' as const};
        // A missing ledger row is ambiguous: never silently reset an existing agent's budget.
        if (db.prepare(`SELECT 1 FROM human_thread_open_records r LEFT JOIN thread_open_agent_quota q ON q.thread_id=r.thread_id
          WHERE r.account_id=? AND r.actor_scope<>'human' AND (q.thread_id IS NULL OR q.account_id<>r.account_id OR q.source_session_id<>r.source_session_id OR q.source_thread_id IS NOT r.source_thread_id
          OR CASE WHEN json_valid(r.actor_scope) THEN json_array_length(r.actor_scope)<>5 OR json_extract(r.actor_scope,'$[0]') IS NOT 'agent' OR json_extract(r.actor_scope,'$[1]') IS NOT q.source_session_id OR json_extract(r.actor_scope,'$[2]') IS NOT q.source_turn_id OR json_extract(r.actor_scope,'$[3]') IS NOT q.source_delivery_id ELSE 1 END) LIMIT 1`).get(input.accountId)) return {kind:'conflict' as const};
        const seen=new Set<string>(); let parent=input.sourceThreadId, depth=1;
        while (parent) {
          if (seen.has(parent) || depth>=limits.maxDepth) return {kind:'conflict' as const};
          seen.add(parent); depth++;
          const t=db.prepare('SELECT account_id,project_id FROM human_threads WHERE id=?').get(parent);
          if (!t || t.account_id!==input.accountId || t.project_id!==input.projectId) return {kind:'conflict' as const};
          const ancestor=db.prepare('SELECT source_thread_id FROM human_thread_open_records WHERE thread_id=?').get(parent);
          parent=ancestor?.source_thread_id==null?null:String(ancestor.source_thread_id);
        }
        const active=`NOT EXISTS (SELECT 1 FROM human_thread_bindings b JOIN sessions s ON s.id=b.session_id
          WHERE b.thread_id=q.thread_id AND s.status IN ('done','failed','interrupted')
          AND NOT EXISTS(SELECT 1 FROM human_thread_bindings b2 WHERE b2.thread_id=q.thread_id AND b2.id<>b.id)
          AND NOT EXISTS(SELECT 1 FROM message_delivery d WHERE d.session_id=s.id AND d.state NOT IN ('delivered','cancelled'))) `;
        const atLimit=(sql:string,args:(string|number)[],max:number)=>!!db.prepare(`${sql} LIMIT 1 OFFSET ?`).get(...args,max-1);
        if (atLimit(`SELECT 1 FROM thread_open_agent_quota q WHERE q.account_id=? AND ${active}`,[input.accountId],limits.maxAccountConcurrent) ||
            atLimit(`SELECT 1 FROM thread_open_agent_quota q WHERE q.account_id=? AND ${input.sourceThreadId?'q.source_thread_id=?':'q.source_session_id=?'} AND ${active}`,[input.accountId,input.sourceThreadId??input.sourceSessionId],limits.maxSourceConcurrent) ||
            atLimit('SELECT 1 FROM thread_open_agent_quota q WHERE q.account_id=? AND q.source_session_id=? AND q.source_turn_id=?',[input.accountId,input.sourceSessionId,scope[2]],limits.maxPerTurn)) return {kind:'conflict' as const};
        agent={turn:scope[2],delivery:scope[3]};
      }
      db.prepare('INSERT INTO human_threads(id,account_id,project_id,created_at) VALUES(?,?,?,?)').run(input.threadId,input.accountId,input.projectId,input.now);
      db.prepare(`INSERT INTO human_thread_open_records(thread_id,account_id,actor_scope,request_key,source_kind,source_id,source_session_id,source_thread_id,project_id,workspace_id,worker_id,root,agent_id,model,position,parent_thread_id,title,semantic_hash,created_at,context_kind)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(input.threadId,input.accountId,input.actorScope,input.requestKey,input.source.kind,input.source.id,input.sourceSessionId,input.sourceThreadId,input.projectId,input.workspaceId,input.workerId,input.root,input.agentId,input.model,input.position,input.position==='child'?input.sourceThreadId:null,input.title??null,input.semanticHash,input.now,input.contextKind??'fresh');
      if (agent) db.prepare('INSERT INTO thread_open_agent_quota VALUES(?,?,?,?,?,?)').run(input.threadId,input.accountId,input.sourceSessionId,input.sourceThreadId,agent.turn,agent.delivery);
      return {kind:'accepted' as const,record:byThread(input.threadId)!};
  }
  const rollbackFirst=Symbol('rollback first admission');
  return {find,byThread,first,pending,hasPending,pendingFirst:(threadId:string)=>!db.prepare('SELECT 1 FROM thread_open_first WHERE thread_id=?').get(threadId)?pending(threadId):null,hasExplicit:(threadId:string)=>!!db.prepare('SELECT 1 FROM human_thread_open_records WHERE thread_id=? UNION ALL SELECT 1 FROM thread_open_first WHERE thread_id=? LIMIT 1').get(threadId,threadId),createEmpty:(input:EmptyThreadCreation)=>{try{return inTransaction(db,()=>{const created=createEmpty(input);if(created.kind==='accepted' && input.commit && !input.commit())throw rollbackFirst;return created;});}catch(e){if(e===rollbackFirst)return {kind:'changed' as const};throw e;}},
    createPending:(input:EmptyThreadCreation,intent:PendingFirstIntent)=>{try{return inTransaction(db,()=>{
      if (input.contextKind!=='fork' || intent.author.kind!=='agent' || intent.author.id!==input.accountId || input.actorScope!==JSON.stringify(['agent',intent.author.sourceSessionId,intent.author.sourceTurnId,intent.author.sourceDeliveryId,intent.author.grantId]) || input.requestKey!==intent.messageId || !intent.text.trim() || intent.text.length>32000 || !input.commit) return {kind:'conflict' as const};
      const created=createEmpty(input); if(created.kind!=='accepted') return created;
      if (!input.commit()) throw rollbackFirst;
      const a=intent.author; db.prepare('INSERT INTO thread_open_pending_first VALUES(?,?,?,?,?,?,?,?,?)').run(input.threadId,intent.messageId,intent.text,a.id,a.sourceSessionId,a.sourceTurnId,a.sourceDeliveryId,a.grantId,firstSemantics(intent.messageId,intent.text,a));
      if (!pending(input.threadId)) throw rollbackFirst;
      return created;
    });}catch(e){if(e===rollbackFirst)return {kind:'changed' as const};throw e;}},
    firstTurn:(input:FirstAdmission)=>{try{return inTransaction(db,()=>{const admitted=admitFirst(input);if(admitted.kind==='accepted' && input.commit && !input.commit())throw rollbackFirst;return admitted;});}catch(e){if(e===rollbackFirst)return {kind:'changed' as const};throw e;}},
    createWithFirst:(input:EmptyThreadCreation,admission:FirstAdmission)=>{ try { return inTransaction(db,()=>{
      if (input.threadId!==admission.threadId || input.accountId!==admission.accountId) throw new Error('thread open first mismatch');
      if (!admission.fence()) return {kind:'changed' as const};
      const created=createEmpty(input);
      if (created.kind!=='accepted') return created;
      if (input.commit && !input.commit()) throw rollbackFirst;
      const admitted=admitFirst(admission,true);
      if (admitted.kind!=='accepted') throw rollbackFirst;
      if (admission.commit && !admission.commit()) throw rollbackFirst;
      return admitted;
    }); } catch(e) { if (e===rollbackFirst) return {kind:'changed' as const}; throw e; } }};
}
