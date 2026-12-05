import type { DatabaseSync } from 'node:sqlite';
import { initializeThreadSteerSchema } from './thread-steer.ts';

export type ThreadEventBinding = { bindingId:string; sessionId:string; accountId:string; projectId:string; agentId:string; model:string };
export type ThreadEventRow = { cursor:number; bindingId:string; sessionId:string; sourceSeq?:number; at:number; type:string; payload:string; origin:'journal'|'steer'; turnId?:string; messageId?:string };

/** Install after Thread schema creation, before admitting any bindings. Never backfills existing data. */
export function createSqliteThreadEvents(db:DatabaseSync) {
  initializeThreadSteerSchema(db);
  db.exec(`CREATE TABLE IF NOT EXISTS human_thread_event_bindings (
      binding_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, session_id TEXT NOT NULL UNIQUE);
    CREATE TABLE IF NOT EXISTS human_thread_events (
      cursor INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL, binding_id TEXT NOT NULL,
      session_id TEXT NOT NULL, seq INTEGER NOT NULL, UNIQUE(binding_id,seq));
    CREATE INDEX IF NOT EXISTS human_thread_events_page ON human_thread_events(thread_id,cursor);
    CREATE INDEX IF NOT EXISTS human_thread_event_bindings_thread ON human_thread_event_bindings(thread_id,binding_id);
    CREATE TRIGGER IF NOT EXISTS human_thread_event_track_binding AFTER INSERT ON human_thread_bindings
    WHEN NOT EXISTS (SELECT 1 FROM journal WHERE session_id=NEW.session_id)
      AND EXISTS (SELECT 1 FROM human_threads t WHERE t.id=NEW.thread_id AND t.account_id=NEW.account_id AND t.project_id=NEW.project_id)
    BEGIN INSERT INTO human_thread_event_bindings VALUES(NEW.id,NEW.thread_id,NEW.session_id); END;
    CREATE TRIGGER IF NOT EXISTS human_thread_event_guard_journal BEFORE INSERT ON journal
    WHEN EXISTS (SELECT 1 FROM human_thread_event_bindings tracked WHERE tracked.session_id=NEW.session_id
      AND NOT EXISTS (SELECT 1 FROM human_thread_bindings b JOIN human_threads t ON t.id=b.thread_id AND t.account_id=b.account_id AND t.project_id=b.project_id
        WHERE b.id=tracked.binding_id AND b.thread_id=tracked.thread_id AND b.session_id=tracked.session_id))
    BEGIN SELECT RAISE(ABORT,'thread event binding drift'); END;
    CREATE TRIGGER IF NOT EXISTS human_thread_event_track_journal AFTER INSERT ON journal
    BEGIN
      INSERT INTO human_thread_events(thread_id,binding_id,session_id,seq)
      SELECT b.thread_id,b.id,NEW.session_id,NEW.seq FROM human_thread_bindings b
      JOIN human_thread_event_bindings tracked ON tracked.binding_id=b.id AND tracked.thread_id=b.thread_id AND tracked.session_id=b.session_id
      JOIN human_threads t ON t.id=b.thread_id AND t.account_id=b.account_id AND t.project_id=b.project_id
      WHERE b.session_id=NEW.session_id;
    END;`);
  db.exec('SAVEPOINT thread_event_shared_init');
  try { db.exec(`
    CREATE TABLE IF NOT EXISTS human_thread_event_clock (
      cursor INTEGER PRIMARY KEY AUTOINCREMENT,thread_id TEXT NOT NULL,
      journal_cursor INTEGER UNIQUE, message_id TEXT,
      CHECK ((journal_cursor IS NOT NULL AND message_id IS NULL) OR (journal_cursor IS NULL AND message_id IS NOT NULL)),
      UNIQUE(thread_id,message_id));
    CREATE INDEX IF NOT EXISTS human_thread_event_clock_page ON human_thread_event_clock(thread_id,cursor);
    CREATE TABLE IF NOT EXISTS human_thread_event_clock_init (id INTEGER PRIMARY KEY CHECK(id=1));
    INSERT INTO human_thread_event_clock(cursor,thread_id,journal_cursor)
      SELECT cursor,thread_id,cursor FROM human_thread_events WHERE NOT EXISTS(SELECT 1 FROM human_thread_event_clock_init WHERE id=1);
    INSERT OR IGNORE INTO human_thread_event_clock_init VALUES(1);
    CREATE TRIGGER IF NOT EXISTS human_thread_event_clock_journal AFTER INSERT ON human_thread_events
    BEGIN INSERT INTO human_thread_event_clock(thread_id,journal_cursor) VALUES(NEW.thread_id,NEW.cursor); END;
    DROP TRIGGER IF EXISTS human_thread_event_clock_steer;
    CREATE TRIGGER human_thread_event_clock_steer AFTER INSERT ON human_thread_steer_facts
    BEGIN
      SELECT CASE WHEN NOT EXISTS (
        SELECT 1 FROM human_thread_steer_receipts r
        JOIN human_threads h ON h.id=NEW.thread_id
        JOIN human_thread_turns t ON t.id=NEW.turn_id AND t.thread_id=h.id AND t.session_id=NEW.session_id
        JOIN human_thread_bindings b ON b.id=t.binding_id AND b.thread_id=h.id AND b.session_id=t.session_id AND b.account_id=h.account_id AND b.project_id=h.project_id
        JOIN human_thread_event_bindings tracked ON tracked.binding_id=b.id AND tracked.thread_id=b.thread_id AND tracked.session_id=b.session_id
        WHERE r.thread_id=NEW.thread_id AND r.message_id=NEW.message_id AND r.turn_id=NEW.turn_id AND r.state='accepted' AND r.text=NEW.text
        AND (EXISTS(SELECT 1 FROM human_thread_launch_receipts lr WHERE lr.thread_id=h.id AND lr.turn_id=t.id AND lr.binding_id=b.id AND lr.session_id=t.session_id AND lr.delivery_id=t.delivery_id AND lr.account_id=r.account_id)
          OR (SELECT count(*) FROM human_thread_intents i WHERE i.thread_id=h.id AND i.turn_id=t.id AND i.binding_id=b.id AND i.session_id=t.session_id AND i.delivery_id=t.delivery_id AND i.seq=t.seq AND i.state IN ('granted','completed') AND i.account_id=r.account_id)=1)
        AND json_valid(r.target) AND json_extract(r.target,'$.sessionId')=NEW.session_id AND json_extract(r.target,'$.turnId')=NEW.turn_id
      ) THEN RAISE(ABORT,'thread steer fact drift') END;
      INSERT INTO human_thread_event_clock(thread_id,message_id) VALUES(NEW.thread_id,NEW.message_id);
    END;`);
    db.exec('RELEASE thread_event_shared_init');
  } catch(error) { db.exec('ROLLBACK TO thread_event_shared_init; RELEASE thread_event_shared_init'); throw error; }
  const version=()=>{ const row=db.prepare('SELECT total_changes() AS local, data_version AS external FROM pragma_data_version').get()!; return `${row.local}:${row.external}`; };
  return {
    version,
    thread(id:string):{threadId:string;accountId:string;projectId:string}|null {
      return (db.prepare('SELECT id AS threadId,account_id AS accountId,project_id AS projectId FROM human_threads WHERE id=?').get(id) as {threadId:string;accountId:string;projectId:string}|undefined) ?? null;
    },
    anchor(threadId:string):ThreadEventBinding|null {
      const rows=db.prepare(`SELECT b.id AS bindingId,b.session_id AS sessionId,b.account_id AS accountId,b.project_id AS projectId,b.agent_id AS agentId,b.model
        FROM human_thread_launch_receipts r JOIN human_threads t ON t.id=r.thread_id AND t.account_id=r.account_id
        JOIN human_thread_bindings b ON b.id=r.binding_id AND b.thread_id=t.id AND b.session_id=r.session_id AND b.account_id=t.account_id AND b.project_id=t.project_id
        JOIN human_thread_turns turn ON turn.id=r.turn_id AND turn.thread_id=t.id AND turn.binding_id=b.id AND turn.session_id=b.session_id AND turn.delivery_id=r.delivery_id
        JOIN human_thread_event_bindings tracked ON tracked.binding_id=b.id AND tracked.thread_id=b.thread_id AND tracked.session_id=b.session_id
        WHERE r.thread_id=? LIMIT 2`).all(threadId) as unknown as ThreadEventBinding[];
      return rows.length===1 ? rows[0]! : null;
    },
    bindings(threadId:string,ids:readonly string[]):ThreadEventBinding[]|null {
      const unique=[...new Set(ids)];
      if (unique.length>101) return null;
      const select=db.prepare(`SELECT b.id AS bindingId,b.session_id AS sessionId,b.account_id AS accountId,b.project_id AS projectId,b.agent_id AS agentId,b.model
        FROM human_thread_bindings b JOIN human_threads t ON t.id=b.thread_id AND t.account_id=b.account_id AND t.project_id=b.project_id
        JOIN human_thread_event_bindings tracked ON tracked.binding_id=b.id AND tracked.thread_id=b.thread_id AND tracked.session_id=b.session_id
        WHERE b.thread_id=? AND b.id=?`);
      const rows:ThreadEventBinding[]=[];
      for(const id of unique){ const row=select.get(threadId,id) as ThreadEventBinding|undefined; if(!row)return null; rows.push(row); }
      return rows;
    },
    page(threadId:string,after:number,limit:number):{rows:ThreadEventRow[];hasMore:boolean;lookahead:ThreadEventRow|null} {
      if (!Number.isSafeInteger(after) || after<0 || !Number.isSafeInteger(limit) || limit<1 || limit>100) throw new RangeError('Invalid page');
      const raw=db.prepare(`SELECT c.cursor,c.journal_cursor AS journalCursor,e.thread_id AS eventThread,e.binding_id AS bindingId,e.session_id AS sessionId,e.seq AS sourceSeq,j.at,j.type,j.payload,
        f.thread_id AS factThread,f.message_id AS messageId,f.turn_id AS turnId,f.session_id AS factSession,f.text AS factText,f.accepted_at AS factAt,
        b.id AS factBinding
        FROM human_thread_event_clock c
        LEFT JOIN human_thread_events e ON e.cursor=c.journal_cursor
        LEFT JOIN journal j ON j.session_id=e.session_id AND j.seq=e.seq
        LEFT JOIN human_thread_steer_facts f ON c.journal_cursor IS NULL AND f.thread_id=c.thread_id AND f.message_id=c.message_id
        LEFT JOIN human_thread_steer_receipts r ON r.thread_id=f.thread_id AND r.message_id=f.message_id AND r.turn_id=f.turn_id AND r.state='accepted' AND r.text=f.text AND json_valid(r.target) AND json_extract(r.target,'$.sessionId')=f.session_id AND json_extract(r.target,'$.turnId')=f.turn_id
        LEFT JOIN human_threads h ON h.id=f.thread_id
        LEFT JOIN human_thread_turns t ON t.id=f.turn_id AND t.thread_id=h.id AND t.session_id=f.session_id
        LEFT JOIN human_thread_bindings b ON b.id=t.binding_id AND b.thread_id=h.id AND b.session_id=t.session_id AND b.account_id=h.account_id AND b.project_id=h.project_id
          AND (EXISTS(SELECT 1 FROM human_thread_launch_receipts lr WHERE lr.thread_id=h.id AND lr.turn_id=t.id AND lr.binding_id=b.id AND lr.session_id=t.session_id AND lr.delivery_id=t.delivery_id AND lr.account_id=r.account_id)
            OR (SELECT count(*) FROM human_thread_intents i WHERE i.thread_id=h.id AND i.turn_id=t.id AND i.binding_id=b.id AND i.session_id=t.session_id AND i.delivery_id=t.delivery_id AND i.seq=t.seq AND i.state IN ('granted','completed') AND i.account_id=r.account_id)=1)
        WHERE c.thread_id=? AND c.cursor>? ORDER BY c.cursor LIMIT ?`).all(threadId,after,limit+1) as Record<string,unknown>[];
      const rows:ThreadEventRow[]=raw.map(r=>{
        if(r.journalCursor!==null) {
          if(r.eventThread!==threadId || r.payload===null || r.type===null || r.at===null || r.bindingId===null || r.sessionId===null || r.sourceSeq===null) throw new Error('thread event source missing');
          return {cursor:Number(r.cursor),bindingId:String(r.bindingId),sessionId:String(r.sessionId),sourceSeq:Number(r.sourceSeq),at:Number(r.at),type:String(r.type),payload:String(r.payload),origin:'journal'};
        }
        if(r.factThread!==threadId || r.factBinding===null || r.factSession===null || r.factText===null || r.factAt===null || r.turnId===null || r.messageId===null) throw new Error('thread steer fact missing');
        return {cursor:Number(r.cursor),bindingId:String(r.factBinding),sessionId:String(r.factSession),at:Number(r.factAt),type:'steer',payload:String(r.factText),origin:'steer',turnId:String(r.turnId),messageId:String(r.messageId)};
      });
      return {rows:rows.slice(0,limit),hasMore:rows.length>limit,lookahead:rows[limit]??null};
    }
  };
}
