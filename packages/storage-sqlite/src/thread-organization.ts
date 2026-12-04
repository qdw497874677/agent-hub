import type { DatabaseSync } from 'node:sqlite';
import { inTransaction } from './tx.ts';

export type ThreadOrganization = {threadId:string;title:string|null;pinned:boolean;archived:boolean;updatedAt:number};
export type OrganizationCursor = {pinned:boolean;updatedAt:number;threadId:string};

/** Initialize after the canonical Thread tables. Metadata is never an access grant. */
export function createSqliteThreadOrganization(db:DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS human_thread_organization (
    account_id TEXT NOT NULL, thread_id TEXT NOT NULL REFERENCES human_threads(id) ON DELETE CASCADE,
    title TEXT, pinned INTEGER NOT NULL CHECK(pinned IN (0,1)), archived INTEGER NOT NULL CHECK(archived IN (0,1)),
    updated_at INTEGER NOT NULL, PRIMARY KEY(account_id,thread_id))`);
  const get=(accountId:string,threadId:string):ThreadOrganization => {
    const r=db.prepare('SELECT title,pinned,archived,updated_at FROM human_thread_organization WHERE account_id=? AND thread_id=?').get(accountId,threadId);
    return {threadId,title:r?.title==null?null:String(r.title),pinned:!!r?.pinned,archived:!!r?.archived,updatedAt:Number(r?.updated_at??0)};
  };
  return {
    get,
    canonical(threadId:string,sessionId:string,projectId:string) {
      return !!db.prepare(`SELECT 1 FROM human_threads t JOIN human_thread_launch_receipts r ON r.thread_id=t.id AND r.account_id=t.account_id
        JOIN human_thread_turns first ON first.id=r.turn_id AND first.thread_id=t.id AND first.binding_id=r.binding_id AND first.session_id=r.session_id AND first.delivery_id=r.delivery_id
        JOIN journal j ON j.session_id=first.session_id AND j.seq=first.seq AND j.type='prompt'
        JOIN human_thread_bindings b ON b.thread_id=t.id AND b.account_id=t.account_id AND b.project_id=t.project_id
        WHERE t.id=? AND t.project_id=? AND b.session_id=? AND (SELECT count(*) FROM human_thread_launch_receipts lr WHERE lr.thread_id=t.id)=1`).get(threadId,projectId,sessionId);
    },
    candidates(accountId:string,projectId:string,archived:boolean,after:OrganizationCursor|null) {
      return db.prepare(`SELECT t.id AS threadId,b.session_id AS sessionId,s.updated_at AS updatedAt,COALESCE(o.pinned,0) AS pinned
        FROM human_threads t JOIN human_thread_bindings b ON b.thread_id=t.id AND b.account_id=t.account_id AND b.project_id=t.project_id
        JOIN sessions s ON s.id=b.session_id LEFT JOIN human_thread_organization o ON o.thread_id=t.id AND o.account_id=?
        JOIN human_thread_launch_receipts r ON r.thread_id=t.id AND r.account_id=t.account_id
        JOIN human_thread_turns first ON first.id=r.turn_id AND first.thread_id=t.id AND first.binding_id=r.binding_id AND first.session_id=r.session_id AND first.delivery_id=r.delivery_id
        JOIN journal j ON j.session_id=first.session_id AND j.seq=first.seq AND j.type='prompt'
        WHERE t.project_id=? AND COALESCE(o.archived,0)=? AND (b.id=(SELECT binding_id FROM human_thread_managed m WHERE m.thread_id=t.id) OR
          (NOT EXISTS(SELECT 1 FROM human_thread_managed m WHERE m.thread_id=t.id) AND (SELECT count(*) FROM human_thread_bindings x WHERE x.thread_id=t.id)=1))
        AND (SELECT count(*) FROM human_thread_launch_receipts lr WHERE lr.thread_id=t.id)=1
        AND (? IS NULL OR COALESCE(o.pinned,0)<? OR (COALESCE(o.pinned,0)=? AND (s.updated_at<? OR (s.updated_at=? AND t.id<?))))
        ORDER BY COALESCE(o.pinned,0) DESC,s.updated_at DESC,t.id DESC LIMIT 101`).all(accountId,projectId,Number(archived),after?.pinned==null?null:Number(after.pinned),Number(after?.pinned??false),Number(after?.pinned??false),after?.updatedAt??0,after?.updatedAt??0,after?.threadId??'') as unknown as {threadId:string;sessionId:string;updatedAt:number;pinned:number}[];
    },
    put(accountId:string,threadId:string,value:{title:string|null;pinned:boolean;archived:boolean},now:number,fence:()=>boolean) {
      return inTransaction(db,()=>{
        if(!fence()) return null;
        db.prepare(`INSERT INTO human_thread_organization(account_id,thread_id,title,pinned,archived,updated_at) VALUES(?,?,?,?,?,?)
          ON CONFLICT(account_id,thread_id) DO UPDATE SET title=excluded.title,pinned=excluded.pinned,archived=excluded.archived,updated_at=excluded.updated_at`).run(accountId,threadId,value.title,Number(value.pinned),Number(value.archived),now);
        return get(accountId,threadId);
      });
    }
  };
}
export type ThreadOrganizationStore=ReturnType<typeof createSqliteThreadOrganization>;
