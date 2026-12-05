import { asProjectId, asSessionId, authorizeProject, authorizeSession, type Deps, type Principal } from '@agent-hub/domain';
import type { SqliteStore } from '@agent-hub/storage-sqlite';
import { loadActor } from './role-session.ts';

export type ThreadEventsIndex = {
  version():string;
  thread(id:string):{threadId:string;accountId:string;projectId:string}|null;
  anchor(id:string):{bindingId:string;sessionId:string;accountId:string;projectId:string;agentId:string;model:string}|null;
  bindings(id:string,ids:readonly string[]):{bindingId:string;sessionId:string;accountId:string;projectId:string;agentId:string;model:string}[]|null;
  page(id:string,after:number,limit:number):{rows:{cursor:number;bindingId:string;sessionId:string;sourceSeq?:number;at:number;type:string;payload:string;origin:'journal'|'steer'|'not-sent';turnId?:string;messageId?:string;author?:{id:string;name:string}}[];hasMore:boolean;lookahead:{bindingId:string;sessionId:string}|null};
};
export type ThreadApprovalAction = {bindingId:string;approvalId:string;turnId:string;deliveryId:string;sourceSeq:number};
export type ThreadApprovalActionSource = {threadId:string;bindingId:string;sessionId:string;sourceSeq:number;approvalId:string};
export type ThreadApprovalActions = {actionFor?(principal:Principal,source:ThreadApprovalActionSource):Promise<ThreadApprovalAction|null>};
export type ThreadCollaboration = {enrolled(threadId:string):boolean;canonical(threadId:string):boolean;access(accountId:string,threadId:string):{canRead:boolean;canSend:boolean;canManage:boolean;stewardId:string;teamId:string;projectId:string;audience:'project';archived:boolean}|null};
export type ThreadEventAuthority = ThreadCollaboration & {promptAuthor?(threadId:string,bindingId:string,sessionId:string,seq:number):{id:string;name:string}|null};

// Only deliberately selected primitives are exposed. Never return prompt envelopes or provenance.
const fields:Record<string,readonly string[]> = {
  prompt:['text','promptActor','queuedBehindInterrupted'], text:['delta','subagentId','textOrigin'], thinking:['delta','subagentId'],
  tool_call:['name','input','subagentId'], tool_result:['name','ok','durationMs','output','subagentId'],
  artifact:['path','bytes','subagentId'], ended:['outcome','reason','outcomeUnknown'], diagnostic:['level','text'],
  context_usage:['usedTokens','windowTokens','percent'], compaction:['phase','reason','ok','tokensBefore','tokensAfter','summary','error'],
  approval:['phase','title','detail','expiresAt','decision','by'], subagent:['phase','id','parentId','depth','title','agent','status']
};
function projectEvent(type:string,payload:string):Record<string,unknown> {
  try {
    const value:unknown=JSON.parse(payload);
    if (!value || typeof value!=='object' || Array.isArray(value)) return {kind:'unavailable'};
    const event=value as Record<string,unknown>; const kind=event.kind;
    if (typeof kind!=='string' || kind!==type || !Object.hasOwn(fields,kind) || event.messageSource!==undefined || event.handoff!==undefined) return {kind:'unavailable'};
    const result:Record<string,unknown>={kind};
    for (const key of fields[kind]!) { const v=event[key]; if (v===null || typeof v==='string' || typeof v==='number' || typeof v==='boolean') result[key]=v; }
    return result;
  } catch { return {kind:'unavailable'}; }
}
function requestedApprovalId(payload:string):string|null {
  try {
    const value:unknown=JSON.parse(payload);
    if (!value || typeof value!=='object' || Array.isArray(value)) return null;
    const event=value as Record<string,unknown>;
    return event.kind==='approval' && event.phase==='request' && event.messageSource===undefined && event.handoff===undefined && typeof event.id==='string' && event.id.length>0 && event.id.length<=256 ? event.id : null;
  } catch { return null; }
}

export function createThreadEventsService(
  deps:Pick<Deps,'access'|'projects'|'sessions'|'now'>,
  store:Pick<SqliteStore,'users'|'access'>,
  index:ThreadEventsIndex,
  approval?:ThreadApprovalActions,
  collaboration?:ThreadEventAuthority
) {
  return {
    async events(principal:Principal|null,id:string,after:number,limit:number) {
      if (!principal || principal.via || !deps.access || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(id) || !Number.isSafeInteger(after) || after<0 || !Number.isSafeInteger(limit) || limit<1 || limit>100) return null;
      const version=index.version();
      const thread=index.thread(id); const anchor=index.anchor(id);
      if (!thread || !anchor || anchor.accountId!==thread.accountId || anchor.projectId!==thread.projectId) return null;
      const actor=await loadActor(store.users,store.access,principal.user.id,'thread-events');
      if (!actor) return null;
      const enrolled=collaboration?.enrolled(id)??false;
      const grant=collaboration?.access(actor.user.id,id)??null;
      if(enrolled!==!!grant || (enrolled&&!collaboration?.canonical(id)))return null;
      const actualProject=await deps.projects.byId(asProjectId(thread.projectId));
      if(!actualProject||actualProject.id!==thread.projectId||actualProject.deletedAt!=null)return null;
      if(grant&&(grant.projectId!==thread.projectId||grant.teamId!==actualProject.teamId||grant.audience!=='project'))return null;
      const sharedRead=!!grant?.canRead;
      const project=sharedRead ? {ok:true as const,value:actualProject} : await authorizeProject(deps.access,actor,actualProject,'session.read');
      if (!project.ok) return null;
      let page:ReturnType<ThreadEventsIndex['page']>;
      try { page=index.page(id,after,limit); } catch { return null; }
      const pageRows=page.lookahead ? [...page.rows,page.lookahead] : page.rows;
      const bindings=index.bindings(id,pageRows.map(row=>row.bindingId));
      if (!bindings || bindings.some(b=>b.accountId!==thread.accountId || b.projectId!==thread.projectId)) return null;
      const sources=new Map(bindings.map(b=>[b.bindingId,b]));
      if (pageRows.some(row=>!sources.has(row.bindingId) || sources.get(row.bindingId)!.sessionId!==row.sessionId)) return null;
      const authorized=new Map(bindings.map(b=>[b.bindingId,b])); authorized.set(anchor.bindingId,anchor);
      for (const binding of authorized.values()) {
        const session=await deps.sessions.byId(asSessionId(binding.sessionId));
        if (!session || session.originProjectId!==thread.projectId || (!sharedRead && !(await authorizeSession(deps.access,actor,project.value,session,'session.read')).ok)) return null;
      }
      const expires=Math.min(Infinity,...(actor.grants??[]).map(g=>g.expiresAt??Infinity));
      if (version!==index.version() || deps.now()>=expires) return null;
      const events:{cursor:number;at:number;event:Record<string,unknown>;action?:ThreadApprovalAction;[key:string]:unknown}[]=[];
      for (const row of page.rows) {
        const source=sources.get(row.bindingId)!; const event:Record<string,unknown>=row.origin==='not-sent' && row.payload==='author-or-environment-unavailable' && row.author && row.turnId && row.messageId
          ? {kind:'turn-not-sent',turnId:row.turnId,messageId:row.messageId,author:row.author,reason:row.payload} : row.origin==='steer' ? {kind:'steer',text:row.payload} : projectEvent(row.type,row.payload);
        if(row.origin==='journal'&&row.type==='prompt'&&event.kind==='prompt'&&row.sourceSeq!==undefined) {
          const author=collaboration?.promptAuthor?.(id,row.bindingId,row.sessionId,row.sourceSeq);
          if(author&&typeof author.id==='string'&&author.id.length>0&&author.id.length<=128&&typeof author.name==='string'&&author.name.length<=256) event.author={id:author.id,name:author.name};
        }
        let action:ThreadApprovalAction|null=null;
        const approvalId=row.origin==='journal' && row.type==='approval' && (grant ? grant.canRead&&grant.canSend&&!grant.archived : actor.user.id===thread.accountId) && approval?.actionFor ? requestedApprovalId(row.payload) : null;
        if (approvalId && approval?.actionFor && row.sourceSeq!==undefined) {
          try {
            const proof=await approval.actionFor(principal,{threadId:id,bindingId:row.bindingId,sessionId:row.sessionId,sourceSeq:row.sourceSeq,approvalId});
            if (proof && proof.bindingId===row.bindingId && proof.approvalId===approvalId && proof.sourceSeq===row.sourceSeq && /^[a-zA-Z0-9_.:-]{1,128}$/.test(proof.turnId) && /^[a-zA-Z0-9_.:-]{1,128}$/.test(proof.deliveryId)) action={bindingId:proof.bindingId,approvalId:proof.approvalId,turnId:proof.turnId,deliveryId:proof.deliveryId,sourceSeq:proof.sourceSeq};
          } catch { /* Ambiguous or unavailable evidence is not actionable. */ }
        }
        events.push(row.origin==='not-sent' ? {cursor:row.cursor,at:row.at,event} : {cursor:row.cursor,...(row.origin==='journal' && row.type==='approval' ? {} : {bindingId:row.bindingId,sessionId:row.sessionId,...(row.sourceSeq===undefined?{}:{sourceSeq:row.sourceSeq}),...(row.origin==='steer'?{turnId:row.turnId,messageId:row.messageId}:{})}),at:row.at,agentId:source.agentId,model:source.model,event,...(action?{action}:{})});
      }
      if(!sharedRead) {
        const currentProject=await authorizeProject(deps.access,actor,await deps.projects.byId(asProjectId(thread.projectId)),'session.read');
        if(!currentProject.ok)return null;
        for(const binding of authorized.values()) {
          const session=await deps.sessions.byId(asSessionId(binding.sessionId));
          if(!session||session.originProjectId!==thread.projectId||!(await authorizeSession(deps.access,actor,currentProject.value,session,'session.read')).ok)return null;
        }
      }
      const fresh=collaboration?.access(actor.user.id,id)??null;
      if ((collaboration?.enrolled(id)??false)!==enrolled || (enrolled&&!collaboration?.canonical(id)) || (!!grant!==!!fresh)||(fresh&&(fresh.projectId!==thread.projectId||fresh.teamId!==actualProject.teamId||fresh.audience!=='project'||(sharedRead&&!fresh.canRead)))||version!==index.version() || deps.now()>=expires) return null;
      if(grant&&!fresh?.canSend) for(const entry of events) delete entry.action;
      for(const [n,row] of page.rows.entries()) {
        if(row.origin!=='journal'||row.type!=='prompt'||row.sourceSeq===undefined||!events[n]!.event.author)continue;
        const current=collaboration?.promptAuthor?.(id,row.bindingId,row.sessionId,row.sourceSeq);
        const prior=events[n]!.event.author as {id:string;name:string};
        if(!current||current.id!==prior.id||current.name!==prior.name)delete events[n]!.event.author;
      }
      return {events,nextCursor:events.at(-1)?.cursor??after,hasMore:page.hasMore};
    }
  };
}
export type ThreadEventsService=ReturnType<typeof createThreadEventsService>;
