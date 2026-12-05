import type { ThreadForkRecords } from '@agent-hub/storage-sqlite';
import { createThreadForkService, type ForkActor, type ForkTarget, type FrozenFork, type ThreadForkAdapters } from './thread-fork-context.ts';

/** Authority callbacks must load live identities and project/session/target/worker/
 * provider access. A target must match its persisted explicit-open record. */
export type DurableForkPolicies<Actor extends ForkActor, Request> = Omit<ThreadForkAdapters<Actor,Request>, 'authorize'|'attempt'> & {
  access(actor:Actor, frozen:FrozenFork, target:ForkTarget):Promise<boolean>;
  /** Synchronous live authorization/version fence after asynchronous checks. */
  fence(actor:Actor, frozen:FrozenFork, target:ForkTarget):boolean;
  /** Return the currently configured exact recipient rule revision, or null. */
  policy(frozen:FrozenFork, target:ForkTarget):string|null;
};

/** The UI must get an affirmative human act before calling consent. For the
 * same owner's same recipient, an explicit /fork act supplies that consent;
 * changing agent or model requires a separate confirmation. Never call it for
 * an agent invocation. A grant expires and is also checked at dispatch. */
export function createDurableThreadForkService<Actor extends ForkActor, Request>(records:ThreadForkRecords, policies:DurableForkPolicies<Actor,Request>, now:()=>number) {
  const policy=(f:FrozenFork,t:ForkTarget) => f.source.agentId===t.agentId&&f.source.model===t.model?'same-recipient':policies.policy(f,t);
  const matches=(f:FrozenFork,t:ForkTarget) => {
    const record=records.read(t.threadId);
    return record && JSON.stringify(record.frozen)===JSON.stringify(f) && JSON.stringify(record.target)===JSON.stringify(t) ? record : null;
  };
  const fence=(actor:Actor,f:FrozenFork,t:ForkTarget) => {
    const p=policy(f,t);
    return !!p && policies.fence(actor,f,t) && JSON.stringify(policies.turn(f.source.sessionId,f.boundary.turn))===JSON.stringify(f.boundary) && records.allows(f,t,f.source.ownerId,p,now());
  };
  const service=createThreadForkService<Actor,Request>({
    ...policies,
    async authorize(actor,f,t) {
      const p=policy(f,t);
      return !!p && !!matches(f,t) && await policies.access(actor,f,t) && policies.fence(actor,f,t) && policy(f,t)===p && records.allows(f,t,f.source.ownerId,p,now());
    },
    async attempt(f,t) {
      const r=matches(f,t);
      if(!r) return 'unknown';
      if(r.state==='native-unknown'||r.state==='native')return r.state==='native'?'native':'unknown';
      return r.state==='pending'?'none':'unsupported';
    },
  });
  return {
    freeze:service.freeze,
    /** Synchronous evidence fence for B's create transaction. Caller additionally
     * checks its live source/actor/target authorization fence in that transaction. */
    revalidate(frozen:FrozenFork):boolean {
      return JSON.stringify(policies.turn(frozen.source.sessionId,frozen.boundary.turn))===JSON.stringify(frozen.boundary);
    },
    /** Call within the same transaction as claimPortable and queue admission,
     * after prepare. It is not a replacement for the asynchronous checks. */
    commitFence(actor:Actor,frozen:FrozenFork,target:ForkTarget):boolean {
      const r=matches(frozen,target);
      return !!r && (r.state==='pending'||r.state==='unsupported') && fence(actor,frozen,target);
    },
    /** Call at the queue's final dispatch fence after guard. */
    dispatchFence(actor:Actor,frozen:FrozenFork,target:ForkTarget,payloadHash:string):boolean {
      const r=matches(frozen,target);
      return !!r && r.state==='portable' && r.payloadHash===payloadHash && fence(actor,frozen,target);
    },
    async consent(actor:Actor,frozen:FrozenFork,target:ForkTarget,expiresAt:number):Promise<boolean> {
      if(actor.kind!=='human'||actor.principal.via||actor.principal.user.id!==frozen.source.ownerId||actor.principal.user.id!==target.ownerId)return false;
      const p=policy(frozen,target), time=now();
      if(!p||!matches(frozen,target)||!await policies.access(actor,frozen,target)) return false;
      const source=await policies.resolveFrozen(actor,frozen.source);
      if(!source||JSON.stringify(source)!==JSON.stringify(frozen.source))return false;
      return records.consent(frozen,target,actor.principal.user.id,p,time,expiresAt,()=>policies.fence(actor,frozen,target)&&policy(frozen,target)===p&&JSON.stringify(policies.turn(frozen.source.sessionId,frozen.boundary.turn))===JSON.stringify(frozen.boundary));
    },
    async prepare(actor:Actor,frozen:FrozenFork,target:ForkTarget,text:string) {
      const r=matches(frozen,target);
      if(!r||r.state==='portable') return {kind:'unavailable' as const};
      return service.prepare(actor,frozen,target,text);
    },
    /** This verifies the already claimed payload, not merely a freshly projected
     * preview. Caller must also fence queue dispatch against concurrent changes. */
    async guard(actor:Actor,frozen:FrozenFork,target:ForkTarget,text:string,historyHash:string,actualPayload:string):Promise<boolean> {
      const r=matches(frozen,target);
      if(!r||r.state!=='portable'||r.payloadHash!==historyHash)return false;
      return service.guard(actor,frozen,target,text,historyHash,actualPayload);
    },
  };
}
