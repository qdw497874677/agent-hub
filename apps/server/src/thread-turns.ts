import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { asProjectId, asSessionId, authorizeProject, authorizeSession, conflict, err, forbidden, invalid, ok, type Deps, type Principal, type DomainError, type Result } from '@agent-hub/domain';
import type { EmptyThreadDto } from '@agent-hub/contract';
import type { SqliteStore, createSqliteThreadTurns } from '@agent-hub/storage-sqlite';
import type { ThreadLaunchService } from './thread-launch.ts';
import { loadActor } from './role-session.ts';

type Records=ReturnType<typeof createSqliteThreadTurns>;
export type ThreadTurnInput={messageId:string;text:string;selection?:{agentId:string;model:string};attachmentIds?:string[]};
const validId=(id:string)=>/^[a-zA-Z0-9_.:-]{1,128}$/.test(id);
const denied=()=>forbidden('无权访问此线程');
const changed=()=>conflict('线程或授权已变化，请重试');

export function createThreadTurnsService(deps:Pick<Deps,'access'|'projects'|'sessions'|'queue'|'stream'|'now'>,store:Pick<SqliteStore,'users'|'access'|'threadLaunch'>,launch:ThreadLaunchService,records:Records,getEmpty?:(principal:Principal|null,threadId:string)=>Promise<Result<{thread:EmptyThreadDto},DomainError>>) {
  // The opaque cursor may advance across unreadable candidates; do not expose their IDs or timestamps.
  const cursorKey=randomBytes(32);
  function encodeCursor(projectId:string,after:{updatedAt:number;threadId:string}) {
    const iv=randomBytes(12), cipher=createCipheriv('aes-256-gcm',cursorKey,iv);
    const encrypted=Buffer.concat([cipher.update(JSON.stringify({projectId,...after})),cipher.final()]);
    return Buffer.concat([iv,cipher.getAuthTag(),encrypted]).toString('base64url');
  }
  function decodeCursor(projectId:string,cursor:string) {
    try {
      if (cursor.length>1024 || !/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
      const bytes=Buffer.from(cursor,'base64url'); if (bytes.length<29) return null;
      const cipher=createDecipheriv('aes-256-gcm',cursorKey,bytes.subarray(0,12)); cipher.setAuthTag(bytes.subarray(12,28));
      const parsed=JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)),cipher.final()]).toString());
      if (parsed.projectId!==projectId || !Number.isSafeInteger(parsed.updatedAt) || typeof parsed.threadId!=='string' || !validId(parsed.threadId)) return null;
      return {updatedAt:parsed.updatedAt as number,threadId:parsed.threadId as string};
    } catch { return null; }
  }
  async function read(principal:Principal|null,threadId:string) {
    if (!principal || principal.via || !deps.access) return err(denied());
    const version=store.threadLaunch.version();
    const actor=await loadActor(store.users,store.access,principal.user.id,'thread-turn');
    const binding=records.byThread(threadId);
    if (!actor || !binding) return err(denied());
    const project=await authorizeProject(deps.access,actor,await deps.projects.byId(asProjectId(binding.projectId)),'session.read');
    if (!project.ok) return project;
    const session=await deps.sessions.byId(asSessionId(binding.sessionId));
    if (!session || session.originProjectId!==binding.projectId) return err(denied());
    const allowed=await authorizeSession(deps.access,actor,project.value,session,'session.read');
    if (!allowed.ok) return allowed;
    const expires=Math.min(Infinity,...(actor.grants??[]).map(g=>g.expiresAt??Infinity));
    if (version!==store.threadLaunch.version() || deps.now()>=expires) return err(changed());
    return ok({actor,binding,version,expires});
  }
  function admit(input:Parameters<Records['admit']>[0]) {
    const result=records.admit(input);
    if(result.kind==='accepted') deps.stream.publish({sessionId:asSessionId(input.binding.sessionId),seq:result.seq,event:result.event,status:result.status});
    return result;
  }
  return {
    isEmpty:records.isEmpty,
    async list(principal:Principal|null,projectId:string,cursor?:string) {
      if (!validId(projectId)) return err(invalid('项目 ID 不合法'));
      const after=cursor===undefined ? null : decodeCursor(projectId,cursor);
      if (cursor!==undefined && !after) return err(invalid('游标不合法或已过期'));
      if (!principal || principal.via || !deps.access) return err(denied());
      const version=store.threadLaunch.version();
      const actor=await loadActor(store.users,store.access,principal.user.id,'thread-list');
      if (!actor) return err(denied());
      const project=await authorizeProject(deps.access,actor,await deps.projects.byId(asProjectId(projectId)),'session.read');
      if (!project.ok) return project;
      const candidates=records.candidates(projectId,after), batch=candidates.slice(0,100);
      const threads:{threadId:string;projectId:string;title:string;updatedAt:number}[]=[];
      for (const candidate of batch) {
        if(candidate.sessionId===null) {
          if(!getEmpty)continue;
          const empty=await getEmpty(principal,candidate.threadId);
          if(empty.ok && empty.value.thread.threadId===candidate.threadId && empty.value.thread.state==='empty' && empty.value.thread.projectId===projectId)threads.push({threadId:candidate.threadId,projectId,title:empty.value.thread.title??'新线程',updatedAt:candidate.updatedAt});
          continue;
        }
        const session=await deps.sessions.byId(asSessionId(candidate.sessionId));
        if (!session || session.originProjectId!==projectId) continue;
        if (!(await authorizeSession(deps.access,actor,project.value,session,'session.read')).ok) continue;
        threads.push({threadId:candidate.threadId,projectId,title:records.title(candidate.threadId,candidate.sessionId),updatedAt:candidate.updatedAt});
      }
      const expires=Math.min(Infinity,...(actor.grants??[]).map(g=>g.expiresAt??Infinity));
      if (version!==store.threadLaunch.version() || deps.now()>=expires) return err(changed());
      const last=batch.at(-1);
      return ok({threads,...(candidates.length>100 && last ? {nextCursor:encodeCursor(projectId,last)} : {})});
    },
    async get(principal:Principal|null,threadId:string) {
      if (!validId(threadId)) return err(invalid('线程 ID 不合法'));
      const r=await read(principal,threadId); if (!r.ok) return r;
      const {binding:b,actor,version,expires}=r.value;
      const check=actor.user.id===b.accountId ? await launch.check(b) : null;
      if (version!==store.threadLaunch.version() || deps.now()>=expires) return err(changed());
      return ok({thread:{threadId:b.threadId,projectId:b.projectId,sessionId:b.sessionId,agentId:b.agentId,model:b.model,canSend:!!check?.ok && check.value(),...(records.hasPortableFork(threadId)?{forkContext:'portable' as const}:{})}});
    },
    async children(principal:Principal|null,threadId:string) {
      if(!validId(threadId))return err(invalid('线程 ID 不合法'));
      const version=store.threadLaunch.version();
      const visible=async(id:string):Promise<{threadId:string;title:string;state:'empty'|'active'}|null>=>{
        if(records.isEmpty(id)) {
          const result=await getEmpty?.(principal,id);
          return result?.ok&&result.value.thread.threadId===id&&result.value.thread.state==='empty'?{threadId:id,title:result.value.thread.title??'新线程',state:'empty'}:null;
        }
        const result=await read(principal,id);
        return result.ok?{threadId:id,title:records.title(id,result.value.binding.sessionId),state:'active'}:null;
      };
      if(!await visible(threadId))return err(denied());
      const children:{threadId:string;title:string;state:'empty'|'active'}[]=[];
      for(const id of records.children(threadId)) {const item=await visible(id);if(item)children.push(item);}
      if(version!==store.threadLaunch.version() || !await visible(threadId))return err(changed());
      for(const child of children)if(!await visible(child.threadId))return err(changed());
      if(version!==store.threadLaunch.version())return err(changed());
      return ok({children});
    },
    async receipt(principal:Principal|null,threadId:string,messageId:string) {
      if (!validId(threadId)||!validId(messageId)) return err(invalid('ID 不合法'));
      const r=await read(principal,threadId); if (!r.ok) return r;
      if (r.value.actor.user.id!==r.value.binding.accountId) return err(denied());
      const found=records.lookup(r.value.binding,messageId);
      if (found.kind==='conflict') return err(conflict('消息收据存在歧义'));
      return ok({receipt:found.kind==='found'?found.receipt:null});
    },
    async send(principal:Principal|null,threadId:string,input:ThreadTurnInput) {
      if (!validId(threadId)||!validId(input.messageId)||/^(manual_|scheduled_)/.test(input.messageId)||!input.text.trim()||input.text.length>32000) return err(invalid('消息参数不合法'));
      if (input.attachmentIds?.length) return err(conflict('暂不支持附件'));
      for (let attempt=0;attempt<4;attempt++) {
        const initial=await read(principal,threadId); if (!initial.ok) return initial;
        const result=await deps.queue.run(initial.value.binding.sessionId,async()=>{
          const r=await read(principal,threadId); if (!r.ok) return r;
          const {binding:b,actor,version,expires}=r.value;
          if (actor.user.id!==b.accountId) return err(denied());
          if (input.selection && (input.selection.agentId!==b.agentId || input.selection.model!==b.model)) return err(conflict('暂不支持切换 Agent 或模型'));
          const prior=records.lookup(b,input.messageId);
          if (prior.kind==='conflict') return err(conflict('消息收据存在歧义'));
          if (prior.kind==='found') return records.matches(prior.hash,input.text) ? ok({receipt:prior.receipt}) : err(conflict('消息 ID 已用于不同内容'));
          const check=await launch.check(b); if (!check.ok) return check;
          if (version!==store.threadLaunch.version()||deps.now()>=expires||!check.value()) return null;
          const event={kind:'prompt' as const,text:input.text,promptActor:'account' as const,clientMessageId:input.messageId,author:{id:actor.user.id,name:actor.user.displayName}};
          const admitted=admit({binding:b,messageId:input.messageId,text:input.text,turnId:`turn_${randomUUID()}`,deliveryId:`dlv_${randomUUID()}`,event,now:deps.now(),fence:()=>version===store.threadLaunch.version() && deps.now()<expires && check.value()});
          if (admitted.kind==='changed') return null;
          if (admitted.kind==='conflict') return err(conflict('消息 ID 已用于不同内容'));
          return ok({receipt:admitted.receipt});
        });
        if (result) return result;
      }
      return err(changed());
    },
    async sendAutomation(principal:Principal,threadId:string,input:{key:string;text:string;selection:{agentId:string;model:string};allowed:()=>boolean}) {
      if(!validId(threadId)||!validId(input.key)||!input.text.trim()||input.text.length>32000)return err(invalid('自动化参数不合法'));
      const initial=await read(principal,threadId);if(!initial.ok)return initial;
      return deps.queue.run(initial.value.binding.sessionId,async()=>{
        const r=await read(principal,threadId);if(!r.ok)return r;
        const {binding:b,actor,version,expires}=r.value;
        if(actor.user.id!==b.accountId)return err(denied());
        if(input.selection.agentId!==b.agentId||input.selection.model!==b.model)return err(changed());
        const check=await launch.check(b);if(!check.ok)return check;
        const fence=()=>version===store.threadLaunch.version()&&deps.now()<expires&&check.value()&&input.allowed();
        if(!fence())return err(changed());
        const event={kind:'prompt' as const,text:input.text,promptActor:'system' as const,clientMessageId:input.key};
        const admitted=admit({binding:b,messageId:input.key,text:input.text,turnId:`turn_${randomUUID()}`,deliveryId:`dlv_${randomUUID()}`,event,now:deps.now(),fence,automationKey:input.key});
        if(admitted.kind!=='accepted')return err(changed());
        return ok({receipt:admitted.receipt});
      });
    }
  };
}
export type ThreadTurnsService=ReturnType<typeof createThreadTurnsService>;
