import { randomUUID } from 'node:crypto';
import { conflict, err, forbidden, invalid, nextCronAt, ok, parseCron, type Principal } from '@agent-hub/domain';
import type { createSqliteThreadAutomation } from '@agent-hub/storage-sqlite';
import type { ThreadTurnsService } from './thread-turns.ts';
import type { ThreadDispatchService } from './thread-dispatch.ts';

export type ThreadAutomationInput={name:string;prompt:string;cron:string;timeZone:string;selection:{agentId:string;model:string}};
type Records=ReturnType<typeof createSqliteThreadAutomation>;
const identifier=(id:string)=>/^[a-zA-Z0-9_.:-]{1,128}$/.test(id);

export function createThreadAutomationService(input:{turns:ThreadTurnsService;managed?:ThreadDispatchService;records:Records;now:()=>number;loadPrincipal?:(id:string)=>Promise<Principal|null>;sourceAuthority?:(principal:Principal,threadId:string)=>Promise<{metadata:boolean;history:boolean;manage:boolean;run:boolean;expiresAt?:number;historySessionIds?:readonly string[]}>}) {
  const {turns,managed,records,now}=input;
  async function authorization(principal:Principal|null,threadId:string) {
    if(!identifier(threadId)) return err(invalid('线程 ID 不合法'));
    const version=records.version(),isManaged=managed?.managed(threadId)===true;
    const result=await (isManaged?managed!:turns).get(principal,threadId);
    if(!result.ok)return result;
    const thread=result.value.thread;
    // Collaboration membership alone never confers automation management authority.
    const rights=principal?await input.sourceAuthority?.(principal,threadId):undefined;
    if(version!==records.version())return err(conflict('自动化授权正在变化'));
    const canCreate=!!rights?.run&&thread.canSend;
    return ok({rights:rights??{metadata:false,history:false,manage:false,run:false},canCreate,version,expiresAt:rights?.expiresAt??Infinity,selection:{agentId:thread.agentId,model:thread.model}});
  }
  function project(s:ReturnType<Records['list']>[number],manage:boolean,run:boolean,history:boolean,historySessionIds:readonly string[]=[]) {
    const last=history?records.last(s.id):undefined;
    const visible=last&&(last.sourceSessionId===null||historySessionIds.includes(last.sourceSessionId));
    return {id:s.id,name:s.name,cron:s.cron,timeZone:s.timeZone,enabled:s.enabled,nextRunAt:s.nextRunAt,...(visible?{lastRun:{...(last.at===undefined?{}:{at:last.at}),state:last.state==='completed'?last.outcome??'unknown':last.state==='cancelled'?'not-sent' as const:last.state==='pending'?'unknown' as const:last.state}}:{}),capabilities:{pause:manage&&s.enabled,resume:manage&&!s.enabled,run:run&&s.enabled}};
  }
  async function dispatch(principal:Principal,occurrence:ReturnType<Records['pending']>[number]) {
    const schedule=records.get(occurrence.threadId,occurrence.scheduleId);
    if(!schedule||!records.allowed(occurrence.key))return err(conflict('自动化已暂停或授权已变化'));
    const access=await authorization(principal,occurrence.threadId);
    if(!access.ok)return access;
    if(!access.value.canCreate||access.value.selection.agentId!==schedule.agentId||access.value.selection.model!==schedule.model)return err(forbidden('自动化执行授权已变化'));
    const allowed=()=>records.version()===access.value.version&&now()<access.value.expiresAt&&records.allowed(occurrence.key);
    return managed?.managed(occurrence.threadId)
      ? managed.send(principal,occurrence.threadId,{messageId:occurrence.key,text:schedule.prompt,selection:{agentId:schedule.agentId,model:schedule.model},disclosure:'only-this'},{key:occurrence.key,allowed})
      : turns.sendAutomation(principal,occurrence.threadId,{key:occurrence.key,text:schedule.prompt,selection:{agentId:schedule.agentId,model:schedule.model},allowed});
  }
  return {
    async checkIntent(threadId:string,deliveryId:string) {
      const occurrence=records.delivery(threadId,deliveryId);
      if(!occurrence)return ok(()=>true);
      if(!records.allowed(occurrence.key))return err(forbidden('自动化执行已暂停'));
      const version=records.version();
      const actor=await input.loadPrincipal?.(occurrence.actorId);
      if(!actor){records.fence(occurrence.key);return err(forbidden('自动化执行授权已撤销'));}
      const access=await authorization(actor,threadId),schedule=records.get(threadId,occurrence.scheduleId);
      if(!access.ok||!schedule||!access.value.canCreate||access.value.selection.agentId!==schedule.agentId||access.value.selection.model!==schedule.model){records.fence(occurrence.key);return err(forbidden('自动化执行授权已变化'));}
      if(version!==records.version())return err(conflict('自动化授权正在变化'));
      const expires=Math.min(access.value.expiresAt,...(actor.grants??[]).map(g=>g.expiresAt??Infinity));
      return ok(()=>version===records.version()&&now()<expires&&records.allowed(occurrence.key));
    },
    async checkDelivery(threadId:string,deliveryId:string) { return this.checkIntent(threadId,deliveryId); },
    async list(principal:Principal|null,threadId:string) {
      const access=await authorization(principal,threadId);if(!access.ok)return access;
      const {rights,canCreate}=access.value;
      return ok({automations:rights.metadata?records.list(threadId).map(s=>project(s,rights.manage&&s.creatorId===principal?.user.id,canCreate&&s.creatorId===principal?.user.id,rights.history,'historySessionIds' in rights?rights.historySessionIds:undefined)):[],capabilities:{create:canCreate},...(canCreate?{selection:access.value.selection}:{})});
    },
    async create(principal:Principal|null,threadId:string,body:ThreadAutomationInput) {
      if(!body||typeof body.name!=='string'||!body.name.trim()||body.name.length>128||typeof body.prompt!=='string'||!body.prompt.trim()||body.prompt.length>4000||typeof body.cron!=='string'||!parseCron(body.cron)||typeof body.timeZone!=='string'||!body.timeZone||!body.selection||typeof body.selection.agentId!=='string'||typeof body.selection.model!=='string')return err(invalid('自动化参数不合法'));
      try {new Intl.DateTimeFormat('en',{timeZone:body.timeZone});} catch {return err(invalid('时区不合法'));}
      const next=nextCronAt(body.cron,now(),body.timeZone);if(next===null)return err(invalid('无法计算下一次执行时间'));
      const access=await authorization(principal,threadId);if(!access.ok)return access;
      if(!principal||!access.value.canCreate)return err(forbidden('无权管理此线程的自动化'));
      if(body.selection.agentId!==access.value.selection.agentId||body.selection.model!==access.value.selection.model)return err(conflict('执行选择已变化'));
      const id=`automation_${randomUUID()}`;
      if(!records.create({id,threadId,creatorId:principal.user.id,name:body.name.trim(),prompt:body.prompt,cron:body.cron,timeZone:body.timeZone,agentId:body.selection.agentId,model:body.selection.model,nextRunAt:next},()=>records.version()===access.value.version&&now()<access.value.expiresAt))return err(conflict('自动化授权正在变化'));
      return ok({automation:project(records.get(threadId,id)!,true,true,access.value.rights.history,'historySessionIds' in access.value.rights?access.value.rights.historySessionIds:undefined)});
    },
    async run(principal:Principal|null,threadId:string,id:string,requestId:string) {
      if(!principal||!identifier(id)||!identifier(requestId))return err(invalid('自动化参数不合法'));
      const access=await authorization(principal,threadId);if(!access.ok)return access;
      if(!access.value.canCreate)return err(forbidden('无权执行此自动化'));
      if(records.get(threadId,id)?.creatorId!==principal.user.id)return err(forbidden('无权执行此自动化'));
      const claim=records.manual(threadId,id,principal.user.id,requestId,now(),()=>records.version()===access.value.version&&now()<access.value.expiresAt);
      if(claim.kind==='changed')return err(conflict('自动化授权正在变化'));
      if(claim.kind==='missing')return err(forbidden('无权访问此自动化'));
      if(claim.kind==='busy')return err(conflict('已有执行尚未结束'));
      if(claim.kind==='replay'&&claim.occurrence.state!=='pending')return ok({state:claim.occurrence.state});
      const result=await dispatch(principal,claim.occurrence);if(!result.ok){records.cancelPending(claim.occurrence.key);return result;}
      return ok({state:'accepted' as const});
    },
    async tick(at:number) {
      records.settle();
      for(const s of records.due(at)) {
        const next=nextCronAt(s.cron,at,s.timeZone);if(next===null)continue;
        const nextSlot=nextCronAt(s.cron,s.nextRunAt,s.timeZone);
        if(nextSlot===null)continue;
        if(at-s.nextRunAt>Math.min((nextSlot-s.nextRunAt)/2,3600000)) {records.advance(s.id,s.nextRunAt,next);continue;}
        records.claim(s.id,s.nextRunAt,next,`scheduled_${s.id}_${s.nextRunAt}`,s.nextRunAt);
      }
      for(const occurrence of records.pending()) {
        const principal=await input.loadPrincipal?.(occurrence.actorId);
        if(!principal){records.cancelPending(occurrence.key);continue;}
        const result=await dispatch(principal,occurrence);
        if(!result.ok)records.cancelPending(occurrence.key);
      }
    },
    async setEnabled(principal:Principal|null,threadId:string,id:string,enabled:boolean) {
      if(!identifier(id)||typeof enabled!=='boolean')return err(invalid('自动化参数不合法'));
      const access=await authorization(principal,threadId);if(!access.ok)return access;
      if(!access.value.rights.manage)return err(forbidden('无权管理此线程的自动化'));
      if(!principal||records.get(threadId,id)?.creatorId!==principal.user.id)return err(forbidden('无权管理此线程的自动化'));
      if(!records.setEnabled(threadId,id,enabled,()=>records.version()===access.value.version&&now()<access.value.expiresAt))return err(conflict('自动化授权正在变化'));
      return ok({automation:project(records.get(threadId,id)!,true,access.value.canCreate,access.value.rights.history,'historySessionIds' in access.value.rights?access.value.rights.historySessionIds:undefined)});
    }
  };
}
export type ThreadAutomationService=ReturnType<typeof createThreadAutomationService>;
