import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FrozenTurn } from './thread-fork-source.ts';

export type ForkSourceRecord = { projectId:string; threadId?:string; bindingId?:string; sessionId:string; ownerId:string; workerId:string; workspaceId:string; root:string; agentId:string; model:string };
export type ForkTargetRecord = { threadId:string; ownerId:string; projectId:string; workerId:string; workspaceId:string; agentId:string; model:string };
export type FrozenForkRecord = { source:ForkSourceRecord; boundary:FrozenTurn };
export type ForkAttemptState = 'pending'|'native-unknown'|'native'|'unsupported'|'portable';
export type ForkRecord = { frozen:FrozenForkRecord; target:ForkTargetRecord; state:ForkAttemptState; attemptId:string|null; nativeRef:string|null; payloadHash:string|null };

const hash = (value:unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validHash = (s:string) => /^[a-f0-9]{64}$/.test(s);
const validId = (s:unknown):s is string => typeof s==='string' && s.length>0 && Buffer.byteLength(s)<=512 && !/[\x00-\x1f\x7f]/.test(s);
const scopeHash = (frozen:FrozenForkRecord,target:ForkTargetRecord) => hash([frozen.source.projectId,frozen.source.threadId??null,frozen.source.bindingId??null,frozen.source.sessionId,frozen.source.ownerId,frozen.source.workerId,frozen.source.workspaceId,frozen.source.root,frozen.source.agentId,frozen.source.model,frozen.boundary.sessionId,frozen.boundary.turn,frozen.boundary.promptSeq,frozen.boundary.endedSeq,frozen.boundary.deliveryId,frozen.boundary.outcome,target.threadId,target.ownerId,target.projectId,target.workerId,target.workspaceId,target.agentId,target.model]);
const valid = (f:FrozenForkRecord,t:ForkTargetRecord) => {
  const s=f.source,b=f.boundary;
  return [s.projectId,s.sessionId,s.ownerId,s.workerId,s.workspaceId,s.root,s.agentId,s.model,t.threadId,t.ownerId,t.projectId,t.workerId,t.workspaceId,t.agentId,t.model,b.deliveryId].every(validId)
    && (s.threadId===undefined||validId(s.threadId)) && (s.bindingId===undefined||validId(s.bindingId))
    && s.sessionId===b.sessionId && s.projectId===t.projectId && s.workerId===t.workerId && s.workspaceId===t.workspaceId
    && Number.isSafeInteger(b.turn) && b.turn>0 && Number.isSafeInteger(b.promptSeq) && b.promptSeq>0 && Number.isSafeInteger(b.endedSeq) && b.endedSeq>b.promptSeq
    && ['done','failed','stopped','interrupted'].includes(b.outcome);
};

/** Durable state, not an authorization service. All mutation callers must hold a
 * transaction where required and provide a synchronous live authorization fence.
 * In particular `create` is called inside B's target-thread transaction after
 * rereading the exact terminal evidence; it intentionally does not BEGIN itself. */
export function createSqliteThreadForkRecords(db:DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS human_thread_fork_context (
    thread_id TEXT PRIMARY KEY, scope_hash TEXT NOT NULL, frozen TEXT NOT NULL, target TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','native-unknown','native','unsupported','portable')),
    attempt_id TEXT UNIQUE, native_ref TEXT, payload_hash TEXT,
    CHECK((state='native-unknown' AND attempt_id IS NOT NULL AND native_ref IS NULL AND payload_hash IS NULL)
      OR (state='native' AND attempt_id IS NOT NULL AND native_ref IS NOT NULL AND payload_hash IS NULL)
      OR (state='portable' AND native_ref IS NULL AND payload_hash IS NOT NULL)
      OR (state IN ('pending','unsupported') AND native_ref IS NULL AND payload_hash IS NULL))
  );
  CREATE TABLE IF NOT EXISTS human_thread_fork_consent (
    thread_id TEXT NOT NULL REFERENCES human_thread_fork_context(thread_id), scope_hash TEXT NOT NULL,
    account_id TEXT NOT NULL, policy_id TEXT NOT NULL, granted_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    revoked_at INTEGER, PRIMARY KEY(thread_id,scope_hash,account_id,policy_id)
  );
  CREATE TABLE IF NOT EXISTS human_thread_fork_native_point (
    thread_id TEXT PRIMARY KEY REFERENCES human_thread_fork_context(thread_id), attempt_id TEXT NOT NULL UNIQUE, point TEXT NOT NULL
  );`);
  function read(threadId:string):ForkRecord|null {
    try {
      const row=db.prepare('SELECT * FROM human_thread_fork_context WHERE thread_id=?').get(threadId);
      if(!row || typeof row.frozen!=='string'||typeof row.target!=='string') return null;
      const frozen=JSON.parse(row.frozen) as FrozenForkRecord, target=JSON.parse(row.target) as ForkTargetRecord;
      if(!valid(frozen,target)||target.threadId!==threadId||scopeHash(frozen,target)!==row.scope_hash) return null;
      if(!['pending','native-unknown','native','unsupported','portable'].includes(String(row.state))) return null;
      return {frozen,target,state:row.state as ForkAttemptState,attemptId:typeof row.attempt_id==='string'?row.attempt_id:null,nativeRef:typeof row.native_ref==='string'?row.native_ref:null,payloadHash:typeof row.payload_hash==='string'?row.payload_hash:null};
    } catch {return null;}
  }
  const matches=(r:ForkRecord|null,f:FrozenForkRecord,t:ForkTargetRecord)=>!!r && scopeHash(r.frozen,r.target)===scopeHash(f,t);
  return {
    read,
    create(frozen:FrozenForkRecord,target:ForkTargetRecord,fence:()=>boolean):boolean {
      if(!valid(frozen,target)||!fence()) return false;
      const existing=read(target.threadId);
      if(existing) return matches(existing,frozen,target);
      const result=db.prepare("INSERT OR IGNORE INTO human_thread_fork_context(thread_id,scope_hash,frozen,target,state) VALUES(?,?,?,?,'pending')").run(target.threadId,scopeHash(frozen,target),JSON.stringify(frozen),JSON.stringify(target));
      return result.changes===1;
    },
    /** Only a verified human's explicit act may call this; policy identity is
     * current exact allowlist revision, or `same-recipient` for same scope. */
    consent(frozen:FrozenForkRecord,target:ForkTargetRecord,accountId:string,policyId:string,now:number,expiresAt:number,fence:()=>boolean):boolean {
      if(!valid(frozen,target)||!matches(read(target.threadId),frozen,target)||!validId(accountId)||!validId(policyId)||!Number.isSafeInteger(now)||!Number.isSafeInteger(expiresAt)||expiresAt<=now||!fence()) return false;
      if(accountId!==frozen.source.ownerId || accountId!==target.ownerId) return false;
      const sameRecipient=frozen.source.agentId===target.agentId&&frozen.source.model===target.model;
      if(sameRecipient ? policyId!=='same-recipient' : policyId==='same-recipient') return false;
      db.prepare(`INSERT INTO human_thread_fork_consent VALUES(?,?,?,?,?,?,NULL)
        ON CONFLICT(thread_id,scope_hash,account_id,policy_id) DO UPDATE SET granted_at=excluded.granted_at,expires_at=excluded.expires_at,revoked_at=NULL`).run(target.threadId,scopeHash(frozen,target),accountId,policyId,now,expiresAt);
      return true;
    },
    allows(frozen:FrozenForkRecord,target:ForkTargetRecord,accountId:string,policyId:string,now:number):boolean {
      if(!valid(frozen,target)||!matches(read(target.threadId),frozen,target)||!Number.isSafeInteger(now))return false;
      return !!db.prepare('SELECT 1 FROM human_thread_fork_consent WHERE thread_id=? AND scope_hash=? AND account_id=? AND policy_id=? AND revoked_at IS NULL AND granted_at<=? AND expires_at>?').get(target.threadId,scopeHash(frozen,target),accountId,policyId,now,now);
    },
    revoke(threadId:string,accountId:string,now:number):void {
      db.prepare('UPDATE human_thread_fork_consent SET revoked_at=? WHERE thread_id=? AND account_id=? AND revoked_at IS NULL').run(now,threadId,accountId);
    },
    nativePoint(threadId:string,attemptId:string):unknown {
      const row=db.prepare('SELECT point FROM human_thread_fork_native_point WHERE thread_id=? AND attempt_id=?').get(threadId,attemptId);
      try{return row&&typeof row.point==='string'?JSON.parse(row.point):null;}catch{return null;}
    },
    claimNativePoint(frozen:FrozenForkRecord,target:ForkTargetRecord,attemptId:string,point:unknown,fence:()=>boolean):boolean {
      if(db.isTransaction||!validId(attemptId)||!matches(read(target.threadId),frozen,target)||!fence())return false;
      try {
        const serialized=JSON.stringify(point);if(typeof serialized!=='string'||Buffer.byteLength(serialized)>8192)return false;
        db.exec('BEGIN IMMEDIATE');
        if(!fence()||db.prepare("UPDATE human_thread_fork_context SET state='native-unknown',attempt_id=? WHERE thread_id=? AND state='pending'").run(attemptId,target.threadId).changes!==1){db.exec('ROLLBACK');return false;}
        db.prepare('INSERT INTO human_thread_fork_native_point VALUES(?,?,?)').run(target.threadId,attemptId,serialized);
        db.exec('COMMIT');return true;
      }catch {if(db.isTransaction)db.exec('ROLLBACK');return false;}
    },
    /** Persist uncertainty before invoking a side-effecting native request. No
     * second claim can succeed, including after process restart. */
    claimNative(frozen:FrozenForkRecord,target:ForkTargetRecord,attemptId:string,fence:()=>boolean):boolean {
      if(!validId(attemptId)||!matches(read(target.threadId),frozen,target)||!fence())return false;
      return db.prepare("UPDATE human_thread_fork_context SET state='native-unknown',attempt_id=? WHERE thread_id=? AND state='pending'").run(attemptId,target.threadId).changes===1;
    },
    /** `unsupported` requires proof no side effect occurred. `native` requires
     * exact adapter boundary and an independently verified native reference. */
    settleNative(threadId:string,attemptId:string,result:{kind:'unsupported'}|{kind:'native';nativeRef:string;sourceNativeRef:string}):boolean {
      if(!validId(attemptId)||(result.kind==='native'&&(!validId(result.nativeRef)||!validId(result.sourceNativeRef)||result.nativeRef===result.sourceNativeRef)))return false;
      return db.prepare("UPDATE human_thread_fork_context SET state=?,native_ref=? WHERE thread_id=? AND attempt_id=? AND state='native-unknown'").run(result.kind,result.kind==='native'?result.nativeRef:null,threadId,attemptId).changes===1;
    },
    /** Claim in the same DB transaction as the normal first-delivery enqueue.
     * Only a never-attempted or explicitly unsupported native attempt can pass. */
    claimPortable(frozen:FrozenForkRecord,target:ForkTargetRecord,payloadHash:string,fence:()=>boolean):boolean {
      if(!validHash(payloadHash)||!matches(read(target.threadId),frozen,target)||!fence())return false;
      return db.prepare("UPDATE human_thread_fork_context SET state='portable',payload_hash=? WHERE thread_id=? AND state IN ('pending','unsupported')").run(payloadHash,target.threadId).changes===1;
    },
  };
}
export type ThreadForkRecords = ReturnType<typeof createSqliteThreadForkRecords>;
