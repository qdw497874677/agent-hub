import type { DatabaseSync } from 'node:sqlite';
import { applyEvent, type Session, type SessionEvent } from '@agent-hub/domain';
import { toSession } from './mappers.ts';
import { inTransaction } from './tx.ts';
import { admittedPrompt } from './admitted-prompt.ts';

interface Key { projectId: string; botId: string; accountId: string }
export interface DirectBinding extends Key { sessionId: string; workspaceId: string; workerId: string; root: string }
export interface DirectReceipt { sessionId: string; requestId: string; seq: number; turn: number; deliveryId: string; state: 'queued' }
type Prompt = Extract<SessionEvent, {kind:'prompt'}>;
type Admission = { kind: 'changed' } | { kind:'conflict' } | {kind:'replay'; receipt:DirectReceipt} |
  {kind:'accepted'; receipt:DirectReceipt; event:Prompt; status:Session['status']};

/** One writer connection, synchronous atomic admission. The version fence spans async policy
 * reads before BEGIN IMMEDIATE: local writes and commits on other connections both invalidate
 * them. Unrelated concurrent writes can cause a harmless bounded policy re-read. */
export function createBotConversations(db: DatabaseSync, saveSession: (s:Session) => void) {
  db.exec(`CREATE TABLE IF NOT EXISTS bot_direct_binding (
    project_id TEXT NOT NULL, bot_id TEXT NOT NULL, account_id TEXT NOT NULL,
    session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL, worker_id TEXT NOT NULL, root TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)));
    CREATE UNIQUE INDEX IF NOT EXISTS bot_direct_current ON bot_direct_binding(project_id,bot_id,account_id) WHERE active=1;
    CREATE INDEX IF NOT EXISTS bot_direct_generations ON bot_direct_binding(project_id,bot_id,account_id,active);
    CREATE TRIGGER IF NOT EXISTS bot_direct_grant_removed AFTER DELETE ON bot_grants BEGIN
      UPDATE bot_direct_binding SET active=0 WHERE project_id=OLD.project_id AND bot_id=OLD.bot_id AND active=1;
    END;
    CREATE TRIGGER IF NOT EXISTS bot_direct_bot_removed AFTER DELETE ON bots BEGIN
      UPDATE bot_direct_binding SET active=0 WHERE bot_id=OLD.id AND active=1;
    END;
    CREATE TABLE IF NOT EXISTS bot_direct_receipt (
    session_id TEXT NOT NULL REFERENCES bot_direct_binding(session_id) ON DELETE CASCADE,
    request_id TEXT NOT NULL, seq INTEGER NOT NULL, turn INTEGER NOT NULL, delivery_id TEXT NOT NULL UNIQUE,
    PRIMARY KEY(session_id,request_id));`);
  const fields = `project_id AS projectId,bot_id AS botId,account_id AS accountId,session_id AS sessionId,
    workspace_id AS workspaceId,worker_id AS workerId,root`;
  const binding = db.prepare(`SELECT ${fields} FROM bot_direct_binding WHERE project_id=? AND bot_id=? AND account_id=? AND active=1`);
  const byId = db.prepare(`SELECT ${fields} FROM bot_direct_binding WHERE session_id=?`);
  const snapshot = db.prepare('SELECT total_changes() AS local, data_version AS external FROM pragma_data_version');
  const version = () => { const r = snapshot.get()!; return `${r.local}:${r.external}`; };
  const lookup = (k:Key) => binding.get(k.projectId,k.botId,k.accountId) as unknown as DirectBinding | undefined;
  const deliveryOwned = db.prepare('SELECT 1 FROM bot_direct_receipt WHERE session_id=? AND delivery_id=?');
  const retiredRequest = db.prepare(`SELECT 1 FROM bot_direct_binding b JOIN bot_direct_receipt r ON r.session_id=b.session_id
    WHERE b.project_id=? AND b.bot_id=? AND b.account_id=? AND b.active=0 AND r.request_id=? LIMIT 1`);
  const accepted = db.prepare(`SELECT r.seq,r.turn,r.delivery_id AS deliveryId,json_extract(j.payload,'$.text') AS text
    FROM bot_direct_receipt r LEFT JOIN journal j ON j.session_id=r.session_id AND j.seq=r.seq AND j.type='prompt'
    WHERE r.session_id=? AND r.request_id=?`);
  function original(sessionId: string, requestId: string) {
    const row = accepted.get(sessionId, requestId);
    if (!row) return null;
    const receipt: DirectReceipt = {sessionId, requestId, seq:Number(row.seq), turn:Number(row.turn),
      deliveryId:String(row.deliveryId), state:'queued'};
    return {receipt, text:row.text};
  }
  return {
    version, lookup, original,
    bySession: (id:string) => byId.get(id) as unknown as DirectBinding | undefined,
    ownsDelivery: (id:string, deliveryId:string) => !!deliveryOwned.get(id,deliveryId),
    receipt(id:string,requestId:string):DirectReceipt|null {
      return original(id,requestId)?.receipt ?? null;
    },
    admit(input: { version:string; binding:DirectBinding; candidate:Session|null; event:Prompt; deliveryText:string; requestId:string; deliveryId:string; now:number }): Admission {
      return inTransaction(db, ():Admission => {
        if (version() !== input.version) return {kind:'changed'};
        const {binding:b,requestId,deliveryId,now} = input;
        // A late retry after revoke/recreate must never create another job.
        if (retiredRequest.get(b.projectId,b.botId,b.accountId,requestId)) return {kind:'conflict'};
        const existing = lookup(b);
        if (existing?.sessionId !== (input.candidate ? undefined : b.sessionId)) return {kind:'changed'};
        const row = db.prepare('SELECT * FROM sessions WHERE id=?').get(b.sessionId);
        const current = input.candidate ?? (row ? toSession(row) : null);
        if (!current || current.id !== b.sessionId || current.taskId !== null || current.groupId ||
            current.botId !== b.botId || current.createdBy !== b.accountId || current.originProjectId !== b.projectId ||
            current.workerId !== b.workerId || current.workspaceId !== b.workspaceId) return {kind:'conflict'};
        if (input.candidate) {
          // Never adopt or overwrite an unrelated existing session, even on an ID collision.
          if (row || current.lastSeq !== 0) return {kind:'conflict'};
          saveSession(current);
          db.prepare('INSERT INTO bot_direct_binding(project_id,bot_id,account_id,session_id,workspace_id,worker_id,root) VALUES(?,?,?,?,?,?,?)').run(b.projectId,b.botId,b.accountId,b.sessionId,b.workspaceId,b.workerId,b.root);
        } else {
          const prior = original(b.sessionId,requestId);
          if (prior) {
            if (prior.text !== input.event.text) return {kind:'conflict'};
            return {kind:'replay',receipt:prior.receipt};
          }
        }
        const event = admittedPrompt(db, current, input.event);
        const next = applyEvent(current,event,now);
        const {lastSeq:seq,turn} = next;
        db.prepare('INSERT INTO journal(session_id,seq,type,payload,at,turn) VALUES(?,?,?,?,?,?)').run(b.sessionId,seq,'prompt',JSON.stringify(event),now,turn);
        db.prepare('UPDATE sessions SET last_seq=?,turn=?,updated_at=?,status=? WHERE id=?').run(seq,turn,now,next.status,b.sessionId);
        db.prepare(`INSERT INTO message_delivery(id,session_id,seq,kind,payload,state,attempt,next_at,created_at,updated_at)
          VALUES(?,?,?,'prompt',?,'queued',0,?,?,?)`).run(deliveryId,b.sessionId,seq,JSON.stringify({text:input.deliveryText,parts:[]}),now,now,now);
        db.prepare('INSERT INTO bot_direct_receipt VALUES(?,?,?,?,?)').run(b.sessionId,requestId,seq,turn,deliveryId);
        return {kind:'accepted',event,status:next.status,receipt:{sessionId:b.sessionId,requestId,seq,turn,deliveryId,state:'queued'}};
      });
    }
  };
}
