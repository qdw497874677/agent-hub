import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { applyEvent, type SessionEvent } from '@agent-hub/domain';
import type { LaunchBinding } from './thread-launch.ts';
import { toSession } from './mappers.ts';
import { admittedPrompt } from './admitted-prompt.ts';
import { insertPromptInQueue } from './deliveries.ts';
import { inTransaction } from './tx.ts';
import { initializeManagedThreadSchema } from './thread-dispatch.ts';
import { openFirstEvidence } from './thread-open.ts';
import { hasPortableFork } from './thread-fork-projection.ts';

export type TurnReceipt = { threadId:string; bindingId:string; turnId:string; sessionId:string; deliveryId:string; messageId:string; seq:number; turn:number };
const digest = (text:string) => createHash('sha256').update(JSON.stringify({text})).digest('hex');
type Prompt = Extract<SessionEvent,{kind:'prompt'}>;

/** Positive, exact evidence for a first turn created by OpenThread, never a legacy receipt. */
export function openFirst(db:DatabaseSync,threadId:string) {
  const first=openFirstEvidence(db,threadId);
  if(!first)return null;
  const row=db.prepare('SELECT turn FROM journal WHERE session_id=? AND seq=?').get(first.sessionId,first.seq);
  return row?{...first,turn:Number(row.turn)}:null;
}

/** Call after createThreadLaunch has initialized the thread tables. */
export function createSqliteThreadTurns(db:DatabaseSync) {
  initializeManagedThreadSchema(db);
  db.exec(`CREATE TABLE IF NOT EXISTS human_thread_turn_receipts (
    account_id TEXT NOT NULL, thread_id TEXT NOT NULL REFERENCES human_threads(id), message_id TEXT NOT NULL,
    turn_id TEXT NOT NULL REFERENCES human_thread_turns(id), semantic_hash TEXT NOT NULL,
    PRIMARY KEY(account_id,thread_id,message_id))`);
  function byThread(threadId:string):LaunchBinding|undefined {
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='human_thread_open_records'").get() && db.prepare('SELECT 1 FROM human_thread_open_records WHERE thread_id=?').get(threadId) && !openFirst(db,threadId))return undefined;
    const row=db.prepare(`SELECT b.thread_id AS threadId,b.id AS bindingId,b.session_id AS sessionId,b.account_id AS accountId,b.project_id AS projectId,
      b.workspace_id AS workspaceId,b.worker_id AS workerId,b.root,b.agent_id AS agentId,b.model,b.options
      FROM human_thread_bindings b JOIN human_threads t ON t.id=b.thread_id AND t.account_id=b.account_id AND t.project_id=b.project_id WHERE t.id=?
      AND (b.id=(SELECT binding_id FROM human_thread_managed m WHERE m.thread_id=t.id) OR
        (NOT EXISTS(SELECT 1 FROM human_thread_managed m WHERE m.thread_id=t.id) AND (SELECT count(*) FROM human_thread_bindings x WHERE x.thread_id=t.id)=1))`).get(threadId) as unknown as (Omit<LaunchBinding,'options'>&{options:string})|undefined;
    return row ? {...row,options:JSON.parse(row.options)} : undefined;
  }
  function lookup(b:LaunchBinding,messageId:string): {kind:'missing'}|{kind:'conflict'}|{kind:'found';receipt:TurnReceipt;hash:string} {
    const rows=db.prepare(`SELECT r.semantic_hash hash,t.id turnId,t.binding_id bindingId,t.session_id sessionId,t.delivery_id deliveryId,t.seq,j.turn,j.payload
      FROM human_thread_turn_receipts r JOIN human_thread_turns t ON t.id=r.turn_id
      JOIN journal j ON j.session_id=t.session_id AND j.seq=t.seq AND j.type='prompt'
      WHERE r.account_id=? AND r.thread_id=? AND r.message_id=?`).all(b.accountId,b.threadId,messageId);
    const first=db.prepare(`SELECT t.id turnId,t.binding_id bindingId,t.session_id sessionId,t.delivery_id deliveryId,t.seq,j.turn,j.payload
      FROM human_thread_launch_receipts r JOIN human_thread_turns t ON t.id=r.turn_id
      JOIN journal j ON j.session_id=t.session_id AND j.seq=t.seq AND j.type='prompt'
      WHERE r.account_id=? AND r.thread_id=? AND r.command_id=?`).all(b.accountId,b.threadId,messageId);
    const legacy=db.prepare(`SELECT COUNT(*) n FROM journal WHERE session_id=? AND type='prompt' AND CASE WHEN json_valid(payload) THEN json_extract(payload,'$.clientMessageId')=? ELSE 0 END`).get(b.sessionId,messageId)!;
    const legacyReceipt=db.prepare('SELECT 1 FROM human_prompt_receipt WHERE session_id=? AND client_message_id=?').get(b.sessionId,messageId);
    const opened=openFirst(db,b.threadId);
    const openedFirst=opened?.messageId===messageId ? opened : null;
    if (legacyReceipt || rows.length+first.length+Number(!!openedFirst)>1 || Number(legacy.n)!==rows.length+first.length+Number(!!openedFirst)) return {kind:'conflict'};
    if(openedFirst) {
      if(openedFirst.authorKind!=='human'||openedFirst.bindingId!==b.bindingId||openedFirst.sessionId!==b.sessionId)return {kind:'conflict'};
      return {kind:'found',hash:digest(openedFirst.text),receipt:{threadId:b.threadId,bindingId:b.bindingId,turnId:openedFirst.turnId,sessionId:b.sessionId,deliveryId:openedFirst.deliveryId,messageId,seq:openedFirst.seq,turn:openedFirst.turn}};
    }
    const row=rows[0] ?? first[0];
    if (!row) return {kind:'missing'};
    let hash=String(row.hash ?? '');
    try { const event=JSON.parse(String(row.payload)); if (event.kind!=='prompt' || event.promptActor!=='account' || event.author?.id!==b.accountId || event.clientMessageId!==messageId || typeof event.text!=='string') return {kind:'conflict'}; if (first.length) hash=digest(event.text); else if (hash!==digest(event.text)) return {kind:'conflict'}; }
    catch { return {kind:'conflict'}; }
    if (row.bindingId!==b.bindingId || row.sessionId!==b.sessionId) return {kind:'conflict'};
    return {kind:'found',hash,receipt:{threadId:b.threadId,bindingId:b.bindingId,turnId:String(row.turnId),sessionId:b.sessionId,deliveryId:String(row.deliveryId),messageId,seq:Number(row.seq),turn:Number(row.turn)}};
  }
  return {
    byThread, lookup,
    /** A missing binding is not evidence of an empty Thread. */
    isEmpty(threadId:string) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='human_thread_open_records'").get()) return false;
      return !!db.prepare(`SELECT 1 FROM human_thread_open_records r
        JOIN human_threads t ON t.id=r.thread_id AND t.account_id=r.account_id AND t.project_id=r.project_id
        WHERE r.thread_id=? AND NOT EXISTS(SELECT 1 FROM human_thread_bindings b WHERE b.thread_id=t.id)
          AND NOT EXISTS(SELECT 1 FROM human_thread_turns turn WHERE turn.thread_id=t.id)
          AND NOT EXISTS(SELECT 1 FROM human_thread_launch_receipts lr WHERE lr.thread_id=t.id)
          AND NOT EXISTS(SELECT 1 FROM human_thread_managed m WHERE m.thread_id=t.id)
          ${db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='thread_open_first'").get() ? 'AND NOT EXISTS(SELECT 1 FROM thread_open_first f WHERE f.thread_id=t.id)' : ''}`).get(threadId);
    },
    openFirst:(threadId:string)=>openFirst(db,threadId),
    hasPortableFork:(threadId:string)=>hasPortableFork(db,threadId),
    children(threadId:string) {
      if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='human_thread_open_records'").get())return [];
      return db.prepare(`SELECT r.thread_id AS threadId FROM human_thread_open_records r JOIN human_threads t ON t.id=r.thread_id AND t.account_id=r.account_id AND t.project_id=r.project_id
        JOIN human_threads p ON p.id=r.parent_thread_id AND p.project_id=r.project_id
        WHERE r.position='child' AND r.parent_thread_id=? AND r.source_thread_id=r.parent_thread_id ORDER BY r.created_at DESC,r.thread_id DESC LIMIT 100`).all(threadId).map(r=>String(r.threadId));
    },
    candidates(projectId:string,after:{updatedAt:number;threadId:string}|null) {
      const hasOpen=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='human_thread_open_records'").get();
      const legacy=db.prepare(`SELECT t.id AS threadId,b.session_id AS sessionId,s.updated_at AS updatedAt
        FROM human_threads t JOIN human_thread_bindings b ON b.thread_id=t.id AND b.account_id=t.account_id AND b.project_id=t.project_id
        JOIN sessions s ON s.id=b.session_id
        JOIN human_thread_launch_receipts r ON r.thread_id=t.id AND r.account_id=t.account_id
        JOIN human_thread_turns first ON first.id=r.turn_id AND first.thread_id=t.id AND first.binding_id=r.binding_id AND first.session_id=r.session_id AND first.delivery_id=r.delivery_id
        JOIN journal j ON j.session_id=first.session_id AND j.seq=first.seq AND j.type='prompt'
        WHERE t.project_id=? AND (b.id=(SELECT binding_id FROM human_thread_managed m WHERE m.thread_id=t.id) OR
          (NOT EXISTS(SELECT 1 FROM human_thread_managed m WHERE m.thread_id=t.id) AND (SELECT count(*) FROM human_thread_bindings x WHERE x.thread_id=t.id)=1))
        AND (SELECT count(*) FROM human_thread_launch_receipts lr WHERE lr.thread_id=t.id)=1
        ${hasOpen ? 'AND NOT EXISTS(SELECT 1 FROM human_thread_open_records o WHERE o.thread_id=t.id)' : ''}
        AND (? IS NULL OR s.updated_at < ? OR (s.updated_at=? AND t.id < ?))
        ORDER BY s.updated_at DESC,t.id DESC LIMIT 101`).all(projectId,after?.updatedAt??null,after?.updatedAt??null,after?.updatedAt??null,after?.threadId??null) as unknown as {threadId:string;sessionId:string;updatedAt:number}[];
      if(!hasOpen)return legacy;
      const explicit=db.prepare(`SELECT r.thread_id AS threadId,s.updated_at AS updatedAt
        FROM human_thread_open_records r JOIN human_threads t ON t.id=r.thread_id AND t.account_id=r.account_id AND t.project_id=r.project_id
        JOIN human_thread_bindings b ON b.thread_id=t.id JOIN sessions s ON s.id=b.session_id
        WHERE r.project_id=? AND r.position='topLevel' ORDER BY s.updated_at DESC,r.thread_id DESC`).all(projectId);
      const added:{threadId:string;sessionId:string|null;updatedAt:number}[]=[];
      for(const row of explicit) {
        const threadId=String(row.threadId), first=openFirst(db,threadId);
        if(!first)continue;
        const updatedAt=Number(row.updatedAt);
        if(after && (updatedAt>after.updatedAt || (updatedAt===after.updatedAt && threadId>=after.threadId)))continue;
        added.push({threadId,sessionId:first.sessionId,updatedAt});
      }
      const empty=db.prepare(`SELECT r.thread_id AS threadId,r.created_at AS updatedAt FROM human_thread_open_records r
        JOIN human_threads t ON t.id=r.thread_id AND t.account_id=r.account_id AND t.project_id=r.project_id
        WHERE r.project_id=? AND r.position='topLevel' AND NOT EXISTS(SELECT 1 FROM human_thread_bindings b WHERE b.thread_id=t.id)`).all(projectId);
      for(const row of empty) {
        const threadId=String(row.threadId),updatedAt=Number(row.updatedAt);
        if(!this.isEmpty(threadId) || (after && (updatedAt>after.updatedAt || (updatedAt===after.updatedAt && threadId>=after.threadId))))continue;
        added.push({threadId,sessionId:null,updatedAt});
      }
      return [...legacy,...added].sort((a,b)=>b.updatedAt-a.updatedAt || (a.threadId<b.threadId?1:a.threadId>b.threadId?-1:0)).slice(0,101);
    },
    title(threadId:string,sessionId:string) {
      const opened=openFirst(db,threadId);
      if(opened?.sessionId===sessionId)return Array.from(opened.text.replace(/[\u0000-\u001f\u007f-\u009f]+/gu,' ').replace(/\s+/gu,' ').trim()).slice(0,120).join('') || '新线程';
      const row=db.prepare(`SELECT j.payload FROM human_thread_launch_receipts r
        JOIN human_thread_turns t ON t.id=r.turn_id AND t.thread_id=r.thread_id AND t.session_id=r.session_id
        JOIN journal j ON j.session_id=t.session_id AND j.seq=t.seq AND j.type='prompt'
        WHERE r.thread_id=? AND (r.session_id=? OR EXISTS(SELECT 1 FROM human_thread_managed m WHERE m.thread_id=r.thread_id AND m.session_id=?))`).all(threadId,sessionId,sessionId);
      if (row.length!==1) return '新线程';
      try {
        const event=JSON.parse(String(row[0]!.payload));
        if (event.kind!=='prompt' || event.promptActor!=='account' || typeof event.text!=='string') return '新线程';
        return Array.from(event.text.replace(/[\u0000-\u001f\u007f-\u009f]+/gu,' ').replace(/\s+/gu,' ').trim()).slice(0,120).join('') || '新线程';
      } catch { return '新线程'; }
    },
    matches: (hash:string,text:string) => hash===digest(text),
    admit(input:{binding:LaunchBinding;messageId:string;text:string;turnId:string;deliveryId:string;event:Prompt;now:number;fence:()=>boolean;automationKey?:string}) {
      return inTransaction(db,()=>{
        if (!input.fence()) return {kind:'changed' as const};
        if (db.prepare('SELECT 1 FROM human_thread_managed WHERE thread_id=?').get(input.binding.threadId)) return {kind:'changed' as const};
        const b=byThread(input.binding.threadId);
        if (!b || JSON.stringify(b)!==JSON.stringify(input.binding)) return {kind:'changed' as const};
        if(input.automationKey) {
          const eligible=db.prepare(`SELECT 1 FROM thread_automation_occurrences o JOIN thread_automations s ON s.id=o.schedule_id AND s.thread_id=o.thread_id WHERE o.key=? AND o.thread_id=? AND o.state='pending' AND s.enabled=1 AND o.revision=s.revision AND s.prompt=? AND s.agent_id=? AND s.model=?`).get(input.automationKey,b.threadId,input.text,b.agentId,b.model);
          if(!eligible||input.event.promptActor!=='system'||input.event.author) return {kind:'changed' as const};
        }
        const prior=lookup(b,input.messageId);
        if (prior.kind==='conflict') return prior;
        if (prior.kind==='found') return prior.hash===digest(input.text) ? {kind:'replay' as const,receipt:prior.receipt} : {kind:'conflict' as const};
        const row=db.prepare('SELECT * FROM sessions WHERE id=?').get(b.sessionId);
        if (!row) return {kind:'changed' as const};
        const current=toSession(row), event=admittedPrompt(db,current,input.event), next=applyEvent(current,event,input.now);
        db.prepare('INSERT INTO journal(session_id,seq,type,payload,at,turn) VALUES(?,?,?,?,?,?)').run(b.sessionId,next.lastSeq,'prompt',JSON.stringify(event),input.now,next.turn);
        db.prepare('UPDATE sessions SET last_seq=?,turn=?,updated_at=?,status=? WHERE id=?').run(next.lastSeq,next.turn,input.now,next.status,b.sessionId);
        insertPromptInQueue(db,{id:input.deliveryId,sessionId:current.id,seq:next.lastSeq,kind:'prompt',payload:{text:input.text,parts:[]},state:'queued',attempt:0,nextAt:input.now,lastError:null,createdAt:input.now,updatedAt:input.now},true);
        db.prepare('INSERT INTO human_thread_turns VALUES(?,?,?,?,?,?)').run(input.turnId,b.threadId,b.bindingId,b.sessionId,input.deliveryId,next.lastSeq);
        if(input.automationKey) {
          db.prepare('INSERT INTO thread_automation_deliveries VALUES(?,?,?,?)').run(input.automationKey,b.threadId,input.turnId,input.deliveryId);
          db.prepare("UPDATE thread_automation_occurrences SET state='accepted',receipt=? WHERE key=? AND state='pending'").run(JSON.stringify({threadId:b.threadId,turnId:input.turnId,deliveryId:input.deliveryId}),input.automationKey);
        } else db.prepare('INSERT INTO human_thread_turn_receipts VALUES(?,?,?,?,?)').run(b.accountId,b.threadId,input.messageId,input.turnId,digest(input.text));
        return {kind:'accepted' as const,receipt:{threadId:b.threadId,bindingId:b.bindingId,turnId:input.turnId,sessionId:b.sessionId,deliveryId:input.deliveryId,messageId:input.messageId,seq:next.lastSeq,turn:next.turn},event,status:next.status,seq:next.lastSeq};
      });
    }
  };
}
