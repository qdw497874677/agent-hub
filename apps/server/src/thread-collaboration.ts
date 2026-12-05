import { asProjectId, asSessionId, authorizeProject, authorizeSession, type Deps, type Principal } from '@agent-hub/domain';
import type { SqliteStore, createSqliteThreadTurns, ThreadCollaborationStore, CollaborationScope } from '@agent-hub/storage-sqlite';
import { loadActor } from './role-session.ts';

type Outcome<T>={ok:true;value:T}|{ok:false;code:'denied'|'changed'|'invalid'};
const fail=(code:'denied'|'changed'|'invalid'):Outcome<never>=>({ok:false,code});
const valid=(s:string)=>/^[a-zA-Z0-9_.:-]{1,128}$/.test(s);
export function createThreadCollaborationService(deps:Pick<Deps,'access'|'projects'|'sessions'|'now'>, store:Pick<SqliteStore,'users'|'access'>, records:ReturnType<typeof createSqliteThreadTurns>, collaboration:ThreadCollaborationStore, environmentAvailable?:(binding:NonNullable<ReturnType<ThreadCollaborationStore['binding']>>)=>boolean) {
  async function actor(p:Principal|null) {
    if(!p||p.via||!deps.access)return null;
    return loadActor(store.users,store.access,p.user.id,'thread-collaboration');
  }
  async function context(p:Principal|null) {
    const version=collaboration.version(),a=await actor(p); if(!a)return null;
    const expires=Math.min(Infinity,...(a.grants??[]).map(g=>g.expiresAt??Infinity));
    return {id:String(a.user.id),actor:a,fence:()=>version===collaboration.version()&&deps.now()<expires};
  }
  async function legacy(c:NonNullable<Awaited<ReturnType<typeof context>>>,threadId:string) {
    const binding=records.byThread(threadId),canonical=collaboration.binding(threadId); if(!binding||!canonical||binding.threadId!==threadId||binding.projectId!==canonical.projectId||binding.sessionId!==canonical.sessionId||!deps.access)return false;
    const project=await authorizeProject(deps.access,c.actor,await deps.projects.byId(asProjectId(binding.projectId)),'session.read');
    if(!project.ok)return false;
    const session=await deps.sessions.byId(asSessionId(binding.sessionId));
    return !!session&&session.originProjectId===binding.projectId&&(await authorizeSession(deps.access,c.actor,project.value,session,'session.read')).ok;
  }
  async function publicationAccess(c:NonNullable<Awaited<ReturnType<typeof context>>>,threadId:string) {
    const binding=records.byThread(threadId),canonical=collaboration.binding(threadId),sources=collaboration.sourceSessions(threadId);
    if(!binding||!canonical||!sources||binding.threadId!==threadId||binding.projectId!==canonical.projectId||binding.sessionId!==canonical.sessionId||!sources.includes(canonical.sessionId)||!deps.access)return false;
    const project=await authorizeProject(deps.access,c.actor,await deps.projects.byId(asProjectId(canonical.projectId)),'session.read');
    if(!project.ok)return false;
    for(const id of sources) {
      const session=await deps.sessions.byId(asSessionId(id));
      if(!session||session.id!==id||session.originProjectId!==canonical.projectId||!(await authorizeSession(deps.access,c.actor,project.value,session,'session.read')).ok)return false;
    }
    return true;
  }
  const result=<T extends {kind:string}>(r:T):Outcome<T>=>r.kind==='ok'?{ok:true,value:r}:fail(r.kind==='changed'?'changed':r.kind==='invalid'?'invalid':'denied');
  return {
    async get(p:Principal|null,threadId:string) {
      if(!valid(threadId))return fail('invalid'); const c=await context(p); if(!c)return fail('denied');
      const a=collaboration.access(c.id,threadId),b=collaboration.binding(threadId);
      if(!b)return fail('denied');
      const isLegacy=await legacy(c,threadId);
      if(!c.fence())return fail('changed');
      if(!a?.canRead&&!a?.canManage&&!isLegacy)return fail('denied');
      const canManage=a?.canManage??collaboration.canEnroll(c.id,threadId);
      let available=false;try {available=environmentAvailable?.(b)===true;}catch {/* fail closed */}
      if(!c.fence())return fail('changed');
      return {ok:true as const,value:{enrolled:!!a,canInvite:canManage&&!(a?.archived??false),canManage,canTransfer:a?.canTransfer??false,audience:'project' as const,teamId:b.teamId,projectId:b.projectId,version:a?.version??null,stewardId:a?.stewardId??b.ownerId,archived:a?.archived??false,environment:available?{state:'available' as const,root:b.root}:{state:'unavailable' as const},...(a?.canManage?{members:collaboration.members(c.id,threadId),invites:collaboration.invitations(c.id,threadId,deps.now())}:{})}};
    },
    async invite(p:Principal|null,threadId:string,i:{accountId?:string;email?:string;scope:CollaborationScope;expiresAt:number;version:number|null;teamId:string;projectId:string}) {
      if(!valid(threadId)||!valid(i.teamId)||!valid(i.projectId)||!!i.accountId===!!i.email||!!i.accountId&&!valid(i.accountId)||!!i.email&&(i.email.length>320||i.email!==i.email.trim().toLowerCase())||!['read','write'].includes(i.scope)||!Number.isSafeInteger(i.expiresAt)||!(i.version===null||Number.isSafeInteger(i.version)))return fail('invalid');
      const c=await context(p);if(!c)return fail('denied');
      if(i.version===null) {
        const allowed=await publicationAccess(c,threadId);
        if(!c.fence())return fail('changed');
        if(!allowed)return fail('denied');
      }
      return result(collaboration.invite({...i,actorId:c.id,threadId,now:deps.now(),fence:c.fence}));
    },
    async manage(p:Principal|null,threadId:string,i:{version:number;action:'revoke'|'transfer'|'archive';accountId?:string;archived?:boolean}) {
      if(!valid(threadId)||!Number.isSafeInteger(i.version)||i.accountId!==undefined&&!valid(i.accountId))return fail('invalid');
      const c=await context(p);if(!c)return fail('denied');
      return result(collaboration.manage({...i,actorId:c.id,threadId,now:deps.now(),fence:c.fence}));
    },
    async leave(p:Principal|null,threadId:string,version:number) {
      if(!valid(threadId)||!Number.isSafeInteger(version))return fail('invalid');
      const c=await context(p);if(!c)return fail('denied');
      return result(collaboration.leave({actorId:c.id,threadId,version,now:deps.now(),fence:c.fence}));
    },
    async list(p:Principal|null,which:'invites'|'approvals') {
      const c=await context(p);if(!c)return fail('denied');
      const invites=which==='invites'?collaboration.pending(c.id,deps.now()):collaboration.approvals(c.id,deps.now());
      return c.fence()?{ok:true as const,value:{invites}}:fail('changed');
    },
    async decision(p:Principal|null,which:'invites'|'approvals',inviteId:string) {
      if(!valid(inviteId))return fail('invalid');
      const c=await context(p);if(!c)return fail('denied');
      const decision=collaboration.decision(c.id,inviteId,which,deps.now());
      if(!c.fence())return fail('changed');
      return decision?{ok:true as const,value:decision}:fail('denied');
    },
    async threads(p:Principal|null) {
      const c=await context(p);if(!c)return fail('denied');
      const threads=collaboration.shared(c.id);
      return c.fence()?{ok:true as const,value:{threads}}:fail('changed');
    },
    async respond(p:Principal|null,inviteId:string,action:'accept'|'decline'|'approve'|'reject'|'revoke',threadId?:string) {
      if(!valid(inviteId)||threadId!==undefined&&!valid(threadId))return fail('invalid');
      const c=await context(p);if(!c)return fail('denied');
      return result(collaboration.respond({actorId:c.id,inviteId,action,threadId,now:deps.now(),fence:c.fence}));
    }
  };
}
export type ThreadCollaborationService=ReturnType<typeof createThreadCollaborationService>;
