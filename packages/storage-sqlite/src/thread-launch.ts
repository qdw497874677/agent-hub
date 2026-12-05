import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { applyEvent, type Session, type SessionEvent } from '@agent-hub/domain';
import { inTransaction } from './tx.ts';
import { initializeThreadDraftSchema } from './thread-drafts.ts';
import { createSqliteThreadOpen } from './thread-open.ts';

export interface LaunchBody {
  text: string; projectId: string; workspaceId: string; workerId: string; agentId: string; model: string;
  options: Record<string, string>; attachmentIds: string[];
}
export interface LaunchReceipt {
  threadId: string; bindingId: string; turnId: string; sessionId: string; deliveryId: string;
  draftId: string; commandId: string; revision: number;
}
export interface LaunchBinding {
  threadId: string; bindingId: string; sessionId: string; accountId: string; projectId: string;
  workspaceId: string; workerId: string; root: string; agentId: string; model: string; options: Record<string,string>;
}
type Prompt = Extract<SessionEvent, { kind: 'prompt' }>;
export function launchSemantics(body: LaunchBody): string {
  return JSON.stringify({ text: body.text, projectId: body.projectId, workspaceId: body.workspaceId,
    workerId: body.workerId, agentId: body.agentId, model: body.model,
    options: Object.fromEntries(Object.entries(body.options).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)), attachmentIds: body.attachmentIds });
}
function digest(body: LaunchBody): string {
  return createHash('sha256').update(launchSemantics(body)).digest('hex');
}

/** Admission is synchronous and atomic; the caller fences asynchronous authorization with version(). */
export function createThreadLaunch(db: DatabaseSync, saveSession: (session: Session) => void) {
  initializeThreadDraftSchema(db);
  db.exec(`CREATE TABLE IF NOT EXISTS human_threads (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL, project_id TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS human_thread_bindings (
    id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES human_threads(id), session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id),
    account_id TEXT NOT NULL, project_id TEXT NOT NULL, workspace_id TEXT NOT NULL, worker_id TEXT NOT NULL,
    root TEXT NOT NULL, agent_id TEXT NOT NULL, model TEXT NOT NULL, options TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS human_thread_turns (
    id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES human_threads(id), binding_id TEXT NOT NULL REFERENCES human_thread_bindings(id),
    session_id TEXT NOT NULL REFERENCES sessions(id), delivery_id TEXT NOT NULL UNIQUE, seq INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS human_thread_launch_receipts (
    account_id TEXT NOT NULL, draft_id TEXT NOT NULL, command_id TEXT NOT NULL, revision INTEGER NOT NULL,
    thread_id TEXT NOT NULL REFERENCES human_threads(id), binding_id TEXT NOT NULL REFERENCES human_thread_bindings(id),
    turn_id TEXT NOT NULL REFERENCES human_thread_turns(id), session_id TEXT NOT NULL REFERENCES sessions(id),
    delivery_id TEXT NOT NULL UNIQUE, semantic_hash TEXT NOT NULL, PRIMARY KEY(account_id,draft_id));`);
  const version = () => { const row = db.prepare('SELECT total_changes() AS local, data_version AS external FROM pragma_data_version').get()!; return `${row.local}:${row.external}`; };
  function original(accountId: string, draftId: string): { receipt: LaunchReceipt; semanticHash: string; projectId: string } | null {
    const row = db.prepare(`SELECT r.*, t.project_id FROM human_thread_launch_receipts r JOIN human_threads t ON t.id=r.thread_id WHERE r.account_id=? AND r.draft_id=?`).get(accountId, draftId);
    if (!row) return null;
    return { receipt: {threadId:String(row.thread_id),bindingId:String(row.binding_id),turnId:String(row.turn_id),sessionId:String(row.session_id),deliveryId:String(row.delivery_id),draftId:String(row.draft_id),commandId:String(row.command_id),revision:Number(row.revision)}, semanticHash:String(row.semantic_hash), projectId:String(row.project_id) };
  }
  return {
    open: createSqliteThreadOpen(db,saveSession),
    version, original, matchesBody: (semanticHash:string, body:LaunchBody) => semanticHash === digest(body),
    bySession(id: string): LaunchBinding | undefined {
      const row=db.prepare(`SELECT thread_id AS threadId,id AS bindingId,session_id AS sessionId,account_id AS accountId,project_id AS projectId,
        workspace_id AS workspaceId,worker_id AS workerId,root,agent_id AS agentId,model,options FROM human_thread_bindings WHERE session_id=?`).get(id) as unknown as (Omit<LaunchBinding,'options'> & {options:string}) | undefined;
      return row ? {...row, options:JSON.parse(row.options)} : undefined;
    },
    ownsDelivery(sessionId: string, deliveryId: string): boolean {
      return !!db.prepare('SELECT 1 FROM human_thread_turns WHERE session_id=? AND delivery_id=?').get(sessionId,deliveryId);
    },
    admit(input: {version:string; accountId:string; body:LaunchBody; receipt:LaunchReceipt; binding:LaunchBinding; candidate:Session; event:Prompt; now:number; enroll?:(input:{accountId:string;projectId:string;receipt:LaunchReceipt;binding:LaunchBinding})=>void}) {
      return inTransaction(db, () => {
        const { accountId, body, receipt:r, binding:b, candidate:s, event, now } = input;
        const semantic = digest(body);
        if (version() !== input.version) return {kind:'changed' as const};
        const prior = original(accountId,r.draftId);
        if (prior) return prior.semanticHash === semantic ? {kind:'replay' as const,receipt:prior.receipt} : {kind:'conflict' as const};
        const draft = db.prepare('SELECT revision, body, accepted_revision FROM human_thread_draft WHERE account_id=? AND draft_id=?').get(accountId,r.draftId);
        if (!draft || Number(draft.revision) !== r.revision || draft.accepted_revision != null) return {kind:'conflict' as const};
        let saved: LaunchBody;
        try { saved = JSON.parse(String(draft.body)) as LaunchBody; if (digest(saved) !== semantic) return {kind:'conflict' as const}; }
        catch { return {kind:'conflict' as const}; }
        if (s.id !== r.sessionId || s.id !== b.sessionId || s.lastSeq !== 0 || s.taskId !== null || s.botId || s.groupId ||
            s.createdBy !== accountId || s.originProjectId !== body.projectId || s.workerId !== body.workerId ||
            s.workspaceId !== body.workspaceId || s.agentId !== body.agentId || s.model !== body.model ||
            db.prepare('SELECT 1 FROM sessions WHERE id=?').get(s.id)) return {kind:'conflict' as const};
        const marked = db.prepare('UPDATE human_thread_draft SET accepted_revision=? WHERE account_id=? AND draft_id=? AND revision=? AND accepted_revision IS NULL').run(r.revision,accountId,r.draftId,r.revision);
        if (Number(marked.changes) !== 1) return {kind:'conflict' as const};
        saveSession(s);
        db.prepare('INSERT INTO human_threads VALUES(?,?,?,?)').run(r.threadId,accountId,body.projectId,now);
        db.prepare('INSERT INTO human_thread_bindings VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(r.bindingId,r.threadId,s.id,accountId,body.projectId,body.workspaceId,body.workerId,b.root,body.agentId,body.model,JSON.stringify(body.options));
        const next = applyEvent(s,event,now);
        db.prepare('INSERT INTO journal(session_id,seq,type,payload,at,turn) VALUES(?,?,?,?,?,?)').run(s.id,next.lastSeq,'prompt',JSON.stringify(event),now,next.turn);
        db.prepare('UPDATE sessions SET last_seq=?,turn=?,updated_at=?,status=? WHERE id=?').run(next.lastSeq,next.turn,now,next.status,s.id);
        db.prepare(`INSERT INTO message_delivery(id,session_id,seq,kind,payload,state,attempt,next_at,created_at,updated_at) VALUES(?,?,?,'prompt',?,'queued',0,?,?,?)`).run(r.deliveryId,s.id,next.lastSeq,JSON.stringify({text:body.text,parts:[]}),now,now,now);
        db.prepare('INSERT INTO human_thread_turns VALUES(?,?,?,?,?,?)').run(r.turnId,r.threadId,r.bindingId,s.id,r.deliveryId,next.lastSeq);
        db.prepare('INSERT INTO human_thread_launch_receipts VALUES(?,?,?,?,?,?,?,?,?,?)').run(accountId,r.draftId,r.commandId,r.revision,r.threadId,r.bindingId,r.turnId,s.id,r.deliveryId,semantic);
        input.enroll?.({accountId,projectId:body.projectId,receipt:r,binding:b});
        return {kind:'accepted' as const,receipt:r,event,status:next.status,seq:next.lastSeq};
      });
    }
  };
}
