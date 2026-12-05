import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { asProjectId, asSessionId, authorizeProject, authorizeSession, conflict, err, forbidden, invalid, ok, type Deps, type Principal, type DomainError, type Result } from '@agent-hub/domain';
import type { EmptyThreadDto } from '@agent-hub/contract';
import type { SqliteStore, createSqliteThreadTurns } from '@agent-hub/storage-sqlite';
import { loadActor } from './role-session.ts';

export type OrganizationValue={threadId:string;title:string|null;pinned:boolean;archived:boolean;updatedAt:number};
type Cursor={pinned:boolean;updatedAt:number;threadId:string};
export type OrganizationStore={
  get(accountId:string,threadId:string):OrganizationValue;
  canonical(threadId:string,sessionId:string,projectId:string):boolean;
  candidates(accountId:string,projectId:string,archived:boolean,after:Cursor|null):{threadId:string;sessionId:string|null;updatedAt:number;pinned:number}[];
  put(accountId:string,threadId:string,value:{title:string|null;pinned:boolean;archived:boolean},now:number,fence:()=>boolean):OrganizationValue|null;
};
const validId=(id:string)=>/^[a-zA-Z0-9_.:-]{1,128}$/.test(id);
const denied=()=>forbidden('无权访问此线程');
const changed=()=>conflict('线程或授权已变化，请重试');

export function createThreadOrganizationService(deps:Pick<Deps,'access'|'projects'|'sessions'|'now'>, store:Pick<SqliteStore,'users'|'access'|'threadLaunch'>, records:ReturnType<typeof createSqliteThreadTurns>, organization:OrganizationStore, getEmpty?:(principal:Principal|null,threadId:string)=>Promise<Result<{thread:EmptyThreadDto},DomainError>>) {
  const key=randomBytes(32);
  function encode(projectId:string,archived:boolean,after:Cursor) {
    const iv=randomBytes(12), cipher=createCipheriv('aes-256-gcm',key,iv);
    const data=Buffer.concat([cipher.update(JSON.stringify({projectId,archived,...after})),cipher.final()]);
    return Buffer.concat([iv,cipher.getAuthTag(),data]).toString('base64url');
  }
  function decode(projectId:string,archived:boolean,cursor:string):Cursor|null {
    try {
      if(cursor.length>1024||!/^[A-Za-z0-9_-]+$/.test(cursor))return null;
      const b=Buffer.from(cursor,'base64url'); if(b.length<29)return null;
      const c=createDecipheriv('aes-256-gcm',key,b.subarray(0,12));c.setAuthTag(b.subarray(12,28));
      const v=JSON.parse(Buffer.concat([c.update(b.subarray(28)),c.final()]).toString());
      return v.projectId===projectId&&v.archived===archived&&typeof v.pinned==='boolean'&&Number.isSafeInteger(v.updatedAt)&&typeof v.threadId==='string'&&validId(v.threadId)?{pinned:v.pinned,updatedAt:v.updatedAt,threadId:v.threadId}:null;
    } catch{return null;}
  }
  async function actorFor(p:Principal|null) {
    if(!p||p.via||!deps.access)return null;
    return loadActor(store.users,store.access,p.user.id,'thread-organization');
  }
  const expiry=(actor:NonNullable<Awaited<ReturnType<typeof actorFor>>>)=>Math.min(Infinity,...(actor.grants??[]).map(g=>g.expiresAt??Infinity));
  async function read(p:Principal|null,threadId:string) {
    if(!validId(threadId))return err(invalid('线程 ID 不合法'));
    const version=store.threadLaunch.version(),actor=await actorFor(p),binding=records.byThread(threadId);
    if(actor && records.isEmpty(threadId) && getEmpty) {
      const empty=await getEmpty(p,threadId);
      if(!empty.ok||empty.value.thread.threadId!==threadId||empty.value.thread.state!=='empty')return err(denied());
      const expires=expiry(actor),fence=()=>store.threadLaunch.version()===version&&deps.now()<expires&&records.isEmpty(threadId);
      return fence()?ok({accountId:actor.user.id,fence}):err(changed());
    }
    if(!actor||!binding||!deps.access||!organization.canonical(threadId,binding.sessionId,binding.projectId))return err(denied());
    const project=await authorizeProject(deps.access,actor,await deps.projects.byId(asProjectId(binding.projectId)),'session.read');
    if(!project.ok)return err(denied());
    const session=await deps.sessions.byId(asSessionId(binding.sessionId));
    if(!session||session.originProjectId!==binding.projectId||!(await authorizeSession(deps.access,actor,project.value,session,'session.read')).ok)return err(denied());
    const expires=expiry(actor),fence=()=>store.threadLaunch.version()===version&&deps.now()<expires;
    return fence()?ok({accountId:actor.user.id,fence}):err(changed());
  }
  return {
    async get(p:Principal|null,threadId:string) {
      const r=await read(p,threadId); if(!r.ok)return r;
      return ok({organization:organization.get(r.value.accountId,threadId)});
    },
    async put(p:Principal|null,threadId:string,value:{title:string|null;pinned:boolean;archived:boolean}) {
      if(!value||!(value.title===null||(typeof value.title==='string'&&value.title.trim()===value.title&&value.title.length>0&&Array.from(value.title).length<=120&&Buffer.byteLength(value.title)<=480&&!/[\u0000-\u001f\u007f-\u009f]/u.test(value.title)))||typeof value.pinned!=='boolean'||typeof value.archived!=='boolean')return err(invalid('线程设置不合法'));
      const r=await read(p,threadId); if(!r.ok)return r;
      const saved=organization.put(r.value.accountId,threadId,value,deps.now(),r.value.fence);
      return saved?ok({organization:saved}):err(changed());
    },
    async list(p:Principal|null,projectId:string,archived:boolean,cursor?:string) {
      if(!validId(projectId)||typeof archived!=='boolean')return err(invalid('项目 ID 不合法'));
      const after=cursor===undefined?null:decode(projectId,archived,cursor);
      if(cursor!==undefined&&!after)return err(invalid('游标不合法或已过期'));
      const version=store.threadLaunch.version(),actor=await actorFor(p);
      if(!actor||!deps.access)return err(denied());
      const project=await authorizeProject(deps.access,actor,await deps.projects.byId(asProjectId(projectId)),'session.read');
      if(!project.ok)return err(denied());
      const candidates=organization.candidates(actor.user.id,projectId,archived,after),batch=candidates.slice(0,100);
      const threads:(OrganizationValue & {projectId:string;threadUpdatedAt:number;canonicalTitle:string})[]=[];
      for(const candidate of batch) {
        if(candidate.sessionId===null) {
          const empty=await getEmpty?.(p,candidate.threadId);
          if(empty?.ok && empty.value.thread.threadId===candidate.threadId && empty.value.thread.projectId===projectId && empty.value.thread.state==='empty')threads.push({...organization.get(actor.user.id,candidate.threadId),projectId,threadUpdatedAt:candidate.updatedAt,canonicalTitle:empty.value.thread.title??'新线程'});
          continue;
        }
        const session=await deps.sessions.byId(asSessionId(candidate.sessionId));
        if(!session||session.originProjectId!==projectId||!(await authorizeSession(deps.access,actor,project.value,session,'session.read')).ok)continue;
        threads.push({...organization.get(actor.user.id,candidate.threadId),projectId,threadUpdatedAt:candidate.updatedAt,canonicalTitle:records.title(candidate.threadId,candidate.sessionId)});
      }
      if(version!==store.threadLaunch.version()||deps.now()>=expiry(actor))return err(changed());
      const last=batch.at(-1);
      return ok({threads,...(candidates.length>100&&last?{nextCursor:encode(projectId,archived,{pinned:!!last.pinned,updatedAt:last.updatedAt,threadId:last.threadId})}:{})});
    }
  };
}
export type ThreadOrganizationService=ReturnType<typeof createThreadOrganizationService>;
