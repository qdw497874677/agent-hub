import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { inTransaction } from './tx.ts';

export type ThreadAutomation = {id:string;threadId:string;creatorId:string;name:string;prompt:string;agentId:string;model:string;cron:string;timeZone:string;nextRunAt:number;enabled:boolean;revision:number};
export type ThreadAutomationCreate = Omit<ThreadAutomation,'enabled'|'revision'>;
export type ThreadAutomationOccurrence = {key:string;scheduleId:string;threadId:string;actorId:string;plannedAt:number;revision:number;state:'pending'|'accepted'|'cancelled'|'completed';receipt:string|null};

/** Persistence only: authorization and dispatch are always performed by the service. */
export function createSqliteThreadAutomation(db:DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS thread_automations (
    id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, creator_id TEXT NOT NULL, name TEXT NOT NULL,
    prompt TEXT NOT NULL, agent_id TEXT NOT NULL, model TEXT NOT NULL, cron TEXT NOT NULL, time_zone TEXT NOT NULL,
    next_run_at INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL DEFAULT 1);
    CREATE INDEX IF NOT EXISTS thread_automations_thread ON thread_automations(thread_id);
    CREATE TABLE IF NOT EXISTS thread_automation_occurrences (
    key TEXT PRIMARY KEY, schedule_id TEXT NOT NULL REFERENCES thread_automations(id), thread_id TEXT NOT NULL,
    actor_id TEXT NOT NULL, planned_at INTEGER NOT NULL, revision INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','accepted','cancelled','completed')), receipt TEXT);
    CREATE INDEX IF NOT EXISTS thread_automation_occurrences_schedule ON thread_automation_occurrences(schedule_id,state);
    CREATE TABLE IF NOT EXISTS thread_automation_deliveries (
      occurrence_key TEXT PRIMARY KEY REFERENCES thread_automation_occurrences(key),
      thread_id TEXT NOT NULL, turn_id TEXT NOT NULL UNIQUE, delivery_id TEXT NOT NULL UNIQUE);
    CREATE TABLE IF NOT EXISTS thread_automation_fences (occurrence_key TEXT PRIMARY KEY REFERENCES thread_automation_occurrences(key));
    CREATE TRIGGER IF NOT EXISTS thread_automation_deliveries_immutable_update BEFORE UPDATE ON thread_automation_deliveries BEGIN SELECT RAISE(ABORT,'immutable automation provenance'); END;
    CREATE TRIGGER IF NOT EXISTS thread_automation_deliveries_immutable_delete BEFORE DELETE ON thread_automation_deliveries BEGIN SELECT RAISE(ABORT,'immutable automation provenance'); END;`);
  const schedule=(r:Record<string,unknown>):ThreadAutomation=>({id:String(r.id),threadId:String(r.thread_id),creatorId:String(r.creator_id),name:String(r.name),prompt:String(r.prompt),agentId:String(r.agent_id),model:String(r.model),cron:String(r.cron),timeZone:String(r.time_zone),nextRunAt:Number(r.next_run_at),enabled:Number(r.enabled)===1,revision:Number(r.revision)});
  const occurrence=(r:Record<string,unknown>):ThreadAutomationOccurrence=>({key:String(r.key),scheduleId:String(r.schedule_id),threadId:String(r.thread_id),actorId:String(r.actor_id),plannedAt:Number(r.planned_at),revision:Number(r.revision),state:r.state as ThreadAutomationOccurrence['state'],receipt:r.receipt===null?null:String(r.receipt)});
  return {
    version() { const row=db.prepare('SELECT total_changes() AS local, data_version AS external FROM pragma_data_version').get()!;return `${row.local}:${row.external}`; },
    create(input:ThreadAutomationCreate,fence:()=>boolean=()=>true) { return inTransaction(db,()=>{if(!fence())return false;db.prepare('INSERT INTO thread_automations(id,thread_id,creator_id,name,prompt,agent_id,model,cron,time_zone,next_run_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(input.id,input.threadId,input.creatorId,input.name,input.prompt,input.agentId,input.model,input.cron,input.timeZone,input.nextRunAt);return true;}); },
    original(threadId:string) {const r=db.prepare(`SELECT b.thread_id,b.project_id,b.session_id,b.account_id FROM human_thread_launch_receipts x JOIN human_thread_bindings b ON b.id=x.binding_id AND b.thread_id=x.thread_id AND b.session_id=x.session_id AND b.account_id=x.account_id WHERE x.thread_id=?`).get(threadId);return r?{threadId:String(r.thread_id),projectId:String(r.project_id),sessionId:String(r.session_id),accountId:String(r.account_id)}:undefined;},
    get(threadId:string,id:string) { const r=db.prepare('SELECT * FROM thread_automations WHERE thread_id=? AND id=?').get(threadId,id); return r?schedule(r):undefined; },
    list(threadId:string) { return db.prepare('SELECT * FROM thread_automations WHERE thread_id=? ORDER BY id').all(threadId).map(schedule); },
    hasSchedules(threadId:string) { return !!db.prepare('SELECT 1 FROM thread_automations WHERE thread_id=? LIMIT 1').get(threadId); },
    due(now:number) { return db.prepare('SELECT * FROM thread_automations WHERE enabled=1 AND next_run_at<=? ORDER BY next_run_at,id LIMIT 100').all(now).map(schedule); },
    last(scheduleId:string) {
      const r=db.prepare('SELECT o.* FROM thread_automation_occurrences o JOIN thread_automations s ON s.id=o.schedule_id AND s.thread_id=o.thread_id WHERE o.schedule_id=? ORDER BY o.planned_at DESC,o.key DESC LIMIT 1').get(scheduleId);
      if(!r)return undefined;
      const o=occurrence(r);
      // Only project history when immutable occurrence provenance proves its
      // actual session, or a queued intent proves no session has been selected.
      const p=db.prepare('SELECT * FROM thread_automation_deliveries WHERE occurrence_key=? AND thread_id=?').get(o.key,o.threadId);
      let sourceSessionId:string|null|undefined;
      if(!p) {
        if((o.state==='pending'||o.state==='cancelled')&&!db.prepare('SELECT 1 FROM thread_automation_deliveries WHERE occurrence_key=?').get(o.key))sourceSessionId=null;
      } else if(typeof p.turn_id==='string'&&typeof p.delivery_id==='string') {
        const admitted=db.prepare(`SELECT t.session_id FROM human_thread_turns t JOIN human_thread_bindings b ON b.id=t.binding_id AND b.thread_id=t.thread_id AND b.session_id=t.session_id JOIN message_delivery d ON d.id=t.delivery_id AND d.session_id=t.session_id AND d.seq=t.seq WHERE t.id=? AND t.thread_id=? AND t.delivery_id=? AND NOT EXISTS (SELECT 1 FROM human_thread_intents i WHERE i.turn_id=t.id AND (i.thread_id<>t.thread_id OR i.delivery_id<>t.delivery_id OR i.message_id<>? OR i.binding_id IS NOT t.binding_id OR i.session_id IS NOT t.session_id OR i.seq IS NOT t.seq))`).get(p.turn_id,o.threadId,p.delivery_id,o.key);
        if(admitted)sourceSessionId=String(admitted.session_id);
        else if(db.prepare(`SELECT 1 FROM human_thread_intents i WHERE i.thread_id=? AND i.turn_id=? AND i.delivery_id=? AND i.message_id=? AND i.account_id=? AND i.state IN ('queued','not-sent') AND i.binding_id IS NULL AND i.session_id IS NULL AND i.seq IS NULL AND NOT EXISTS(SELECT 1 FROM human_thread_turns t WHERE t.id=i.turn_id OR t.delivery_id=i.delivery_id) AND NOT EXISTS(SELECT 1 FROM message_delivery d WHERE d.id=i.delivery_id)`).get(o.threadId,p.turn_id,p.delivery_id,o.key,o.actorId))sourceSessionId=null;
      }
      if(sourceSessionId===undefined)return undefined;
      if(o.state!=='completed')return {...o,sourceSessionId,outcome:null,at:undefined};
      const ended=db.prepare(`SELECT json_extract(j.payload,'$.outcome') outcome,j.at FROM thread_automation_deliveries p JOIN human_thread_turns t ON t.id=p.turn_id AND t.thread_id=p.thread_id AND t.delivery_id=p.delivery_id JOIN message_delivery d ON d.id=t.delivery_id AND d.session_id=t.session_id AND d.seq=t.seq AND d.state='delivered' JOIN journal j ON j.session_id=d.session_id AND j.type='ended' AND j.seq>d.dispatch_after_seq AND json_valid(j.payload) AND json_extract(j.payload,'$.kind')='ended' AND json_extract(j.payload,'$.deliveryId')=d.id AND json_extract(j.payload,'$.outcome') IN ('done','failed','interrupted','stopped') AND NOT EXISTS(SELECT 1 FROM json_each(j.payload) WHERE key='outcomeUnknown') AND NOT (json_extract(j.payload,'$.outcome')='interrupted' AND coalesce(json_extract(j.payload,'$.reason'),'') LIKE '%outcome_unknown%') WHERE p.occurrence_key=? LIMIT 2`).all(o.key);
      const e=ended.length===1?ended[0]:undefined;
      return {...o,sourceSessionId,at:e&&Number.isSafeInteger(e.at)&&Number(e.at)>0?Number(e.at):undefined,outcome:e?.outcome==='done'?'completed' as const:e?.outcome==='failed'||e?.outcome==='interrupted'||e?.outcome==='stopped'?'failed' as const:'unknown' as const};
    },
    settle() {
      return inTransaction(db,()=>{
      // A not-sent fact alone is insufficient: tie it to the immutable
      // automation provenance and the exact intent, and distinguish a never
      // admitted queued intent from a provably unattempted cancelled delivery.
      const cancelled=Number(db.prepare(`UPDATE thread_automation_occurrences SET state='cancelled'
        WHERE state='accepted' AND EXISTS (
          SELECT 1 FROM thread_automation_deliveries p
          JOIN human_thread_intents i ON i.thread_id=p.thread_id AND i.turn_id=p.turn_id AND i.delivery_id=p.delivery_id AND i.message_id=p.occurrence_key
          JOIN human_thread_not_sent_facts f ON f.thread_id=i.thread_id AND f.ordinal=i.ordinal AND f.turn_id=i.turn_id AND f.message_id=i.message_id AND f.account_id=i.account_id
          WHERE p.occurrence_key=thread_automation_occurrences.key AND p.thread_id=thread_automation_occurrences.thread_id AND i.account_id=thread_automation_occurrences.actor_id AND i.state='not-sent'
          AND (
            (i.binding_id IS NULL AND i.session_id IS NULL AND i.seq IS NULL
             AND NOT EXISTS (SELECT 1 FROM human_thread_turns t WHERE t.id=i.turn_id OR t.delivery_id=i.delivery_id)
             AND NOT EXISTS (SELECT 1 FROM message_delivery d WHERE d.id=i.delivery_id))
            OR EXISTS (SELECT 1 FROM managed_delivery_cancellations c
              JOIN human_thread_turns t ON t.id=i.turn_id AND t.thread_id=i.thread_id AND t.binding_id=i.binding_id AND t.delivery_id=i.delivery_id AND t.session_id=i.session_id AND t.seq=i.seq
              JOIN message_delivery d ON d.id=i.delivery_id AND d.session_id=i.session_id AND d.seq=i.seq
              WHERE c.thread_id=i.thread_id AND c.ordinal=i.ordinal AND c.delivery_id=i.delivery_id AND d.kind='prompt' AND d.state='cancelled' AND d.attempt=0
              AND d.dispatch_worker_id IS NULL AND d.dispatch_start_attempt_id IS NULL AND d.dispatch_attempt_id IS NULL AND d.dispatch_after_seq IS NULL)
          )
        )`).run().changes);
      const completed=Number(db.prepare(`UPDATE thread_automation_occurrences SET state='completed'
        WHERE state='accepted' AND EXISTS (
          SELECT 1 FROM thread_automation_deliveries p
          JOIN human_thread_turns t ON t.id=p.turn_id AND t.thread_id=p.thread_id AND t.delivery_id=p.delivery_id
          JOIN message_delivery d ON d.id=t.delivery_id AND d.session_id=t.session_id AND d.seq=t.seq
          JOIN sessions session ON session.id=d.session_id AND session.worker_id=d.dispatch_worker_id
          WHERE p.occurrence_key=thread_automation_occurrences.key AND d.state='delivered'
          AND d.dispatch_worker_id IS NOT NULL AND d.dispatch_start_attempt_id IS NOT NULL AND d.dispatch_attempt_id IS NOT NULL AND d.dispatch_after_seq IS NOT NULL
          AND d.dispatch_after_seq>=d.seq
          AND (SELECT count(*) FROM journal j WHERE j.session_id=d.session_id AND j.type='ended' AND j.seq>d.dispatch_after_seq AND json_valid(j.payload) AND json_extract(j.payload,'$.deliveryId')=d.id)=1
          AND NOT EXISTS(SELECT 1 FROM journal j WHERE j.session_id=d.session_id AND j.type='approval' AND (NOT json_valid(j.payload) OR json_extract(j.payload,'$.kind')<>'approval' OR typeof(json_extract(j.payload,'$.id'))<>'text' OR json_extract(j.payload,'$.id')='' OR json_extract(j.payload,'$.phase') NOT IN ('request','resolved') OR json_extract(j.payload,'$.phase') IS NULL))
          AND NOT EXISTS(SELECT 1 FROM journal j WHERE j.session_id=d.session_id AND j.type='approval' AND json_valid(j.payload) AND json_extract(j.payload,'$.phase')='request' AND NOT EXISTS(SELECT 1 FROM journal k WHERE k.session_id=j.session_id AND k.type='approval' AND k.seq>j.seq AND json_valid(k.payload) AND json_extract(k.payload,'$.id')=json_extract(j.payload,'$.id') AND json_extract(k.payload,'$.phase')='resolved'))
          AND EXISTS (SELECT 1 FROM journal j WHERE j.session_id=d.session_id AND j.type='ended' AND j.seq>d.dispatch_after_seq AND json_valid(j.payload) AND json_extract(j.payload,'$.deliveryId')=d.id AND json_extract(j.payload,'$.kind')='ended' AND json_extract(j.payload,'$.outcome') IN ('done','failed','interrupted','stopped') AND NOT EXISTS(SELECT 1 FROM json_each(j.payload) WHERE key='outcomeUnknown') AND NOT (json_extract(j.payload,'$.outcome')='interrupted' AND coalesce(json_extract(j.payload,'$.reason'),'') LIKE '%outcome_unknown%'))
        )`).run().changes);
      return cancelled+completed;
      });
    },
    pending() { return db.prepare("SELECT o.* FROM thread_automation_occurrences o JOIN thread_automations s ON s.id=o.schedule_id WHERE o.state='pending' AND s.enabled=1 AND s.revision=o.revision ORDER BY o.planned_at,o.key").all().map(occurrence); },
    cancelPending(key:string) { db.prepare("UPDATE thread_automation_occurrences SET state='cancelled' WHERE key=? AND state='pending'").run(key); },
    fence(key:string) { db.prepare("INSERT OR IGNORE INTO thread_automation_fences(occurrence_key) SELECT key FROM thread_automation_occurrences WHERE key=? AND state IN ('pending','accepted')").run(key); },
    allowed(key:string) { return !!db.prepare("SELECT 1 FROM thread_automation_occurrences o JOIN thread_automations s ON s.id=o.schedule_id AND s.thread_id=o.thread_id WHERE o.key=? AND o.state IN ('pending','accepted') AND s.enabled=1 AND s.revision=o.revision AND NOT EXISTS (SELECT 1 FROM thread_automation_fences f WHERE f.occurrence_key=o.key)").get(key); },
    delivery(threadId:string,deliveryId:string) {
      const row=db.prepare(`SELECT o.* FROM thread_automation_deliveries p JOIN thread_automation_occurrences o ON o.key=p.occurrence_key AND o.thread_id=p.thread_id WHERE p.thread_id=? AND p.delivery_id=?`).get(threadId,deliveryId);
      return row?occurrence(row):undefined;
    },
    manual(threadId:string,id:string,actorId:string,requestId:string,at:number,fence:()=>boolean=()=>true) {
      const key='manual_'+createHash('sha256').update(JSON.stringify([threadId,id,actorId,requestId])).digest('hex');
      return inTransaction(db,()=>{
        if(!fence())return {kind:'changed' as const};
        const existing=db.prepare('SELECT * FROM thread_automation_occurrences WHERE key=?').get(key);
        if(existing) return {kind:'replay' as const,occurrence:occurrence(existing)};
        const row=db.prepare('SELECT * FROM thread_automations WHERE thread_id=? AND id=? AND enabled=1').get(threadId,id);
        if(!row)return {kind:'missing' as const};
        if(db.prepare("SELECT 1 FROM thread_automation_occurrences WHERE schedule_id=? AND state IN ('pending','accepted') LIMIT 1").get(id))return {kind:'busy' as const};
        const s=schedule(row);
        db.prepare("INSERT INTO thread_automation_occurrences(key,schedule_id,thread_id,actor_id,planned_at,revision,state) VALUES(?,?,?,?,?,?,'pending')").run(key,id,threadId,actorId,at,s.revision);
        return {kind:'claimed' as const,occurrence:occurrence(db.prepare('SELECT * FROM thread_automation_occurrences WHERE key=?').get(key)!)};
      });
    },
    claim(id:string,expected:number,next:number,key:string,plannedAt:number) {
      return inTransaction(db,()=>{
        const row=db.prepare('SELECT * FROM thread_automations WHERE id=? AND enabled=1 AND next_run_at=?').get(id,expected);
        if(!row || next<=expected) return false;
        const s=schedule(row);
        db.prepare('UPDATE thread_automations SET next_run_at=? WHERE id=? AND next_run_at=?').run(next,id,expected);
        if(db.prepare("SELECT 1 FROM thread_automation_occurrences WHERE schedule_id=? AND state IN ('pending','accepted') LIMIT 1").get(id)) return false;
        db.prepare("INSERT INTO thread_automation_occurrences(key,schedule_id,thread_id,actor_id,planned_at,revision,state) VALUES(?,?,?,?,?,?,'pending')").run(key,id,s.threadId,s.creatorId,plannedAt,s.revision);
        return true;
      });
    },
    advance(id:string,expected:number,next:number) {return next>expected&&Number(db.prepare('UPDATE thread_automations SET next_run_at=? WHERE id=? AND enabled=1 AND next_run_at=?').run(next,id,expected).changes)===1;},
    setEnabled(threadId:string,id:string,enabled:boolean,fence:()=>boolean=()=>true) {
      return inTransaction(db,()=>{
        if(!fence())return false;
        const result=db.prepare('UPDATE thread_automations SET enabled=?,revision=revision+1 WHERE thread_id=? AND id=? AND enabled<>?').run(Number(enabled),threadId,id,Number(enabled));
        if(Number(result.changes)===0) return !!db.prepare('SELECT 1 FROM thread_automations WHERE thread_id=? AND id=?').get(threadId,id);
        db.prepare("UPDATE thread_automation_occurrences SET state='cancelled' WHERE schedule_id=? AND state='pending'").run(id);
        return true;
      });
    }
  };
}
