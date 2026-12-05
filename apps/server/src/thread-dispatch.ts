import { createHash, randomUUID } from 'node:crypto';
import { asProjectId, asSessionId, authorizeProject, authorizeSession, authorizeWorker, buildAgentHandoffHistory, conflict, err, forbidden, invalid, ok, optionValues, parseHubModel, prepareDerivedSession, prepareTeamThreadBinding, type AgentDescriptor, type AgentHandoffDeliveryEvidence, type DomainError, type JournalEntry, type Principal, type ProviderProtocol, type Result } from '@agent-hub/domain';
import type { ManagedThreadDispatch, ManagedThreadHead, SqliteStore } from '@agent-hub/storage-sqlite';
import { loadActor } from './role-session.ts';
import type { ThreadLaunchService } from './thread-launch.ts';

type Inputs=Parameters<typeof prepareDerivedSession>[0] & {queue:Parameters<typeof import('./thread-turns.ts').createThreadTurnsService>[0]['queue'];stream:Parameters<typeof import('./thread-turns.ts').createThreadTurnsService>[0]['stream']};
type Binding=NonNullable<ReturnType<SqliteStore['threadLaunch']['bySession']>>;
type PolicyInput={projectId:string;workerId:string;sourceAgentId:string;sourceModel:string;targetAgentId:string;targetModel:string};
export type ThreadDispatchAdapters={
  checkProvider(actor:Principal,projectId:string,model:string):Promise<Result<ProviderProtocol|null,DomainError>>;
  readyDescriptors(workerId:string):Promise<readonly AgentDescriptor[]|null>;
  history(sourceId:string,cursor:number):Promise<{entries:readonly JournalEntry[];deliveries:readonly AgentHandoffDeliveryEvidence[]}>;
  targetWindow(workerId:string,agentId:string,model:string):Promise<number|null>;
  historyPolicy(input:PolicyInput):string|null;
  actualPayloadText?(sessionId:string,deliveryId:string):Promise<string|null>;
  automationAllowed?(threadId:string,deliveryId:string):Promise<boolean>;
  /** Project-scoped, caller-visible Hub model IDs; omitted means no extra Hub catalog. */
  hubModels?(actor:Principal,projectId:string):Promise<readonly string[]>;
  collaboration?: {
    enrolled(threadId:string):boolean;
    canonical(threadId:string):boolean;
    access(accountId:string,threadId:string):{canRead:boolean;canSend:boolean;canManage:boolean;stewardId:string;teamId:string;archived:boolean}|null;
    teamEnvironment(binding:Binding,agentId:string,model:string):boolean;
    hasEnvironment(binding:Binding):boolean;
  };
};
export type ManagedTurnInput={messageId:string;text:string;selection:{agentId:string;model:string};disclosure:'only-this'|'with-history';usePreviousConsent?:true;attachmentIds?:string[]};
const id=(x:string)=>/^[a-zA-Z0-9_.:-]{1,128}$/.test(x);
const denied=()=>forbidden('无权访问此线程');
const changed=()=>conflict('线程或授权已变化，请重试');
const receipt=(h:ManagedThreadHead)=>({threadId:h.threadId,turnId:h.turnId,messageId:h.messageId,ordinal:h.ordinal,state:h.state,...(h.state==='not-sent'?{reason:'作者权限或团队执行环境已撤销，未发送'}:{}),...(h.state==='granted'&&h.bindingId&&h.sessionId&&h.seq!==null?{bindingId:h.bindingId,sessionId:h.sessionId,deliveryId:h.deliveryId,seq:h.seq}:{})});

export function createThreadDispatchService(deps:Inputs,store:Pick<SqliteStore,'users'|'access'|'threadLaunch'>,launch:ThreadLaunchService,records:ManagedThreadDispatch,adapters:ThreadDispatchAdapters) {
  const version=()=>store.threadLaunch.version();
  const expiry=(actor:Principal)=>Math.min(Infinity,...(actor.grants??[]).map(g=>g.expiresAt??Infinity));
  const fence=(v:string,actor:Principal)=>()=>version()===v && deps.now()<expiry(actor);
  const access=(accountId:string,threadId:string)=>adapters.collaboration?.access(accountId,threadId)??null;
  const enrolled=(threadId:string)=>adapters.collaboration?.enrolled(threadId)===true;
  const teamFence=(v:string,a:Principal,b:Binding,agentId:string,model:string,teamId:string)=>()=>{const c=access(a.user.id,b.threadId);return fence(v,a)()&&!!c&&!c.archived&&c.canRead&&c.canSend&&c.teamId===teamId&&adapters.collaboration?.teamEnvironment(b,agentId,model)===true;};
  async function actor(userId:string) { return loadActor(store.users,store.access,userId,'thread-dispatch'); }
  async function readable(principal:Principal|null,threadId:string) {
    if(!principal||principal.via||!deps.access||!records.managed(threadId)) return err(denied());
    const v=version(), a=await actor(principal.user.id), b=records.activeBinding(threadId), original=records.originalBinding(threadId);
    if(!a||!b||!original) return err(denied());
    const session=await deps.sessions.byId(asSessionId(b.sessionId));
    if(!session||session.originProjectId!==b.projectId) return err(denied());
    const team=access(a.user.id,threadId);
    if(enrolled(threadId)&&!team)return err(denied());
    if(team) {
      if(!adapters.collaboration?.canonical(threadId))return err(denied());
      if(!team.canRead) {
        const project=await authorizeProject(deps.access,a,await deps.projects.byId(asProjectId(b.projectId)),'session.read');
        if(!project.ok || !(await authorizeSession(deps.access,a,project.value,session,'session.read')).ok)return err(denied());
        if(!fence(v,a)()||!adapters.collaboration.canonical(threadId))return err(changed());
        return ok({actor:a,binding:b,original,session,project:project.value,version:v,team});
      }
      const project=await deps.projects.byId(asProjectId(b.projectId)); if(!project)return err(denied());
      if(!fence(v,a)()||!access(a.user.id,threadId)?.canRead||!adapters.collaboration.canonical(threadId))return err(changed());
      return ok({actor:a,binding:b,original,session,project,version:v,team});
    }
    if(records.isTeamBinding(b.sessionId)) return err(denied());
    const project=await authorizeProject(deps.access,a,await deps.projects.byId(asProjectId(b.projectId)),'session.read');
    if(!project.ok) return project;
    if(!(await authorizeSession(deps.access,a,project.value,session,'session.read')).ok) return err(denied());
    if(!fence(v,a)()) return err(changed());
    return ok({actor:a,binding:b,original,session,project:project.value,version:v,team:null});
  }
  async function sourceAllowed(a:Principal,b:Binding) {
    const project=await deps.projects.byId(asProjectId(b.projectId)), s=await deps.sessions.byId(asSessionId(b.sessionId));
    if(!s||s.originProjectId!==b.projectId||!(await authorizeSession(deps.access,a,project,s,'session.read')).ok||!(await authorizeSession(deps.access,a,project,s,'session.continue')).ok) return null;
    return s;
  }
  function policy(b:Binding,agentId:string,model:string) { return adapters.historyPolicy({projectId:b.projectId,workerId:b.workerId,sourceAgentId:b.agentId,sourceModel:b.model,targetAgentId:agentId,targetModel:model}); }
  function consent(b:Binding,agentId:string,model:string,cursor:number,policyId:string,accountId=b.accountId) { return {accountId,threadId:b.threadId,projectId:b.projectId,workerId:b.workerId,sourceAgentId:b.agentId,sourceModel:b.model,targetAgentId:agentId,targetModel:model,policyId,recipientScope:'exact-source-cursor',sourceBindingId:b.bindingId,sourceCursor:cursor}; }
  async function offering(b:Binding,agentId:string,model:string) {
    const all=await adapters.readyDescriptors(b.workerId), matches=all?.filter(d=>d.id===agentId&&(d.models.includes(model)||!!parseHubModel(model))&&d.capabilities?.prompt?.state==='available')??[];
    if(matches.length!==1) return false;
    const opt=matches[0]!.options.find(o=>o.category==='model'), choice=opt&&optionValues(opt).find(x=>x.value===model);
    return choice?.metadata?.selectable!==false;
  }
  async function target(a:Principal,b:Binding,agentId:string,model:string) {
    if(!await offering(b,agentId,model)) return err(conflict('目标运行时或模型不可用'));
    const placed=await launch.placement(a,{...b,agentId,model,options:{},text:'',attachmentIds:[]});
    if(!placed.ok) return placed;
    const provider=await adapters.checkProvider(a,b.projectId,model);
    if(!provider.ok) return provider;
    if(provider.value!==placed.value.protocol) return err(changed());
    if(placed.value.root!==b.root) return err(changed());
    return placed;
  }
  async function history(a:Principal,b:Binding,agentId:string,model:string,cursor:number,text:string,policyId:string|null) {
    const team=access(a.user.id,b.threadId);
    if(!policyId||policy(b,agentId,model)!==policyId||!(team?team.canRead&&team.canSend&&!team.archived&&adapters.collaboration?.teamEnvironment(b,agentId,model):await sourceAllowed(a,b))) return null;
    const window=await adapters.targetWindow(b.workerId,agentId,model); if(window===null) return null;
    try { const data=await adapters.history(b.sessionId,cursor); const result=buildAgentHandoffHistory({sourceSessionId:b.sessionId,cursor,entries:data.entries,deliveries:data.deliveries,windowTokens:window,currentText:text}); return result.text?result.deliveryText:null; } catch { return null; }
  }
  let running=false, cursor='';
  return {
    managed:(threadId:string)=>records.managed(threadId),
    async get(principal:Principal|null,threadId:string) {
      if(!id(threadId)) return err(invalid('线程 ID 不合法'));
      const r=await readable(principal,threadId); if(!r.ok) return r;
      const b=r.value.binding, check=!r.value.team&&r.value.actor.user.id===b.accountId?await launch.check(b):null;
      if(!fence(r.value.version,r.value.actor)()) return err(changed());
      return ok({thread:{threadId:b.threadId,projectId:b.projectId,sessionId:b.sessionId,bindingId:b.bindingId,agentId:b.agentId,model:b.model,canSend:r.value.team?!!(r.value.team.canSend&&!r.value.team.archived&&adapters.collaboration?.hasEnvironment(r.value.original)):!!check?.ok&&check.value(),managed:true as const,...(r.value.team?{collaborative:true as const}:{})}});
    },
    async choices(principal:Principal|null,threadId:string) {
      const r=await readable(principal,threadId); if(!r.ok) return r;
      const {actor:a,binding:b,session,version:v}=r.value, descriptors=await adapters.readyDescriptors(b.workerId)??[];
      if(r.value.team ? !r.value.team.canSend||r.value.team.archived : a.user.id!==b.accountId) return err(denied());
      if(!r.value.team&&!(await authorizeWorker(deps.access,a,b.workerId)).ok) return err(denied());
      const worker=(await deps.gateway.status()).find(w=>w.workerId===b.workerId&&w.state==='online');
      const hub=await adapters.hubModels?.(a,b.projectId)??[];
      const choices:{agentId:string;model:string;label:string;historyAvailable:boolean;historyApproved?:boolean}[]=[];
      const seenAgents=new Set<string>(), providerChecks=new Map<string,ProviderProtocol|null>();
      const agents=descriptors.filter(d=>{if(seenAgents.has(d.id)||d.capabilities?.prompt?.state!=='available') return false; seenAgents.add(d.id); return true;}).slice(0,100).flatMap(d=>{
        const advertised=worker?.agentModels?.find(x=>x.agentId===d.id);
        if(!worker?.agentIds?.includes(d.id)||advertised?.readiness?.state!=='ready') return [];
        function* models() { yield* d.models; for(const model of hub) if(parseHubModel(model)) yield model; }
        const opt=d.options.find(o=>o.category==='model');
        return [{d,advertised,iterator:models(),seen:new Set<string>(),local:new Set(advertised.models),selectable:new Map(opt?optionValues(opt).map(x=>[x.value,x.metadata?.selectable!==false]):[]),done:false}];
      });
      let truncated=descriptors.length>100, scans=0;
      // Round-robin raw candidates: a large first Agent catalog cannot starve later Agents.
      while(agents.some(x=>!x.done)&&scans<1000&&choices.length<100) {
        for(const entry of agents) {
          if(entry.done) continue;
          if(scans++>=1000||choices.length>=100) { truncated=true; break; }
          const next=entry.iterator.next(); if(next.done) {entry.done=true; continue;}
          const model=next.value; if(entry.seen.has(model)) continue; entry.seen.add(model);
          if(!model.trim()||model.length>512) continue;
          const hubModel=!!parseHubModel(model);
          if(r.value.team&&(hubModel||!adapters.collaboration?.teamEnvironment(r.value.original,entry.d.id,model)))continue;
          if(hubModel) {
            if(!providerChecks.has(model)) { const checked=await adapters.checkProvider(a,b.projectId,model); providerChecks.set(model,checked.ok?checked.value:null); }
            const protocol=providerChecks.get(model);
            if(!protocol||!entry.advertised.providers?.includes(protocol)) continue;
          } else if(!entry.local.has(model)) continue;
          if(entry.selectable.get(model)===false) continue;
          choices.push({agentId:entry.d.id,model,label:entry.d.label,historyAvailable:false});
        }
      }
      if(agents.some(x=>!x.done)) truncated=true;
      // Disclosure preview is lazy and shared, never one journal read per model.
      const eligible=choices.filter(c=>!!policy(b,c.agentId,c.model));
      if(eligible.length&&await sourceAllowed(a,b)) {
        try {
          const snapshot=await adapters.history(b.sessionId,session.lastSeq), projections=new Map<number,boolean>();
          for(const c of eligible) {
            const p=policy(b,c.agentId,c.model), window=await adapters.targetWindow(b.workerId,c.agentId,c.model);
            if(!p||window===null) continue;
            if(!projections.has(window)&&projections.size<4) {
              try { projections.set(window,!!buildAgentHandoffHistory({sourceSessionId:b.sessionId,cursor:session.lastSeq,entries:snapshot.entries,deliveries:snapshot.deliveries,windowTokens:window,currentText:''}).text); } catch { projections.set(window,false); }
            }
            if(!projections.has(window)) {truncated=true; continue;}
            c.historyAvailable=projections.get(window)===true;
            if(c.historyAvailable&&records.allowsHistory(consent(b,c.agentId,c.model,session.lastSeq,p,a.user.id))) c.historyApproved=true;
          }
        } catch { /* fail closed */ }
      }
      if(!fence(v,a)()) return err(changed());
      return ok({choices,...(truncated?{truncated:true,reason:'可选项过多，已按 Agent 公平截取；发送时仍会重新验证'}:{})});
    },
    async receipt(principal:Principal|null,threadId:string,messageId:string) {
      if(!id(threadId)||!id(messageId)) return err(invalid('ID 不合法'));
      const r=await readable(principal,threadId); if(!r.ok) return r;
      if(r.value.team ? !r.value.team.canRead : r.value.actor.user.id!==r.value.binding.accountId) return err(denied());
      const h=records.lookup(r.value.actor.user.id,threadId,messageId);
      return ok({receipt:h?receipt(h):null});
    },
    async send(principal:Principal|null,threadId:string,input:ManagedTurnInput, automation?:{key:string;allowed:()=>boolean}) {
      if(!id(threadId)||!id(input.messageId)||!input.text?.trim()||input.text.length>32000||!input.selection||!id(input.selection.agentId)||!input.selection.model?.trim()||input.selection.model.length>512||!['only-this','with-history'].includes(input.disclosure)||input.attachmentIds?.length||(input.usePreviousConsent&&input.disclosure!=='with-history')) return err(invalid('消息参数不合法或暂不支持附件'));
      if(/^(manual_|scheduled_)/.test(input.messageId)&&(!automation||automation.key!==input.messageId))return err(invalid('消息 ID 保留供自动化使用'));
      const r=await readable(principal,threadId); if(!r.ok) return r;
      const {actor:a,binding:b,session,version:v}=r.value, {agentId,model}=input.selection;
      const team=r.value.team, tf=team?teamFence(v,a,r.value.original,agentId,model,team.teamId):null;
      if(team?!tf!():a.user.id!==b.accountId) return err(denied());
      const prior=records.lookup(a.user.id,threadId,input.messageId);
      if(prior) return !(tf??fence(v,a))()?err(changed()):prior.text===input.text&&prior.agentId===agentId&&prior.model===model&&prior.disclosure.mode===input.disclosure?ok({receipt:receipt(prior)}):err(conflict('消息 ID 已用于不同内容'));
      const source=team?session:(input.disclosure==='with-history'||b.agentId!==agentId||b.model!==model)?await sourceAllowed(a,b):session; if(!source) return err(denied());
      const place=team?await launch.teamPlacement(r.value.original,agentId,model,team.teamId):await target(a,b,agentId,model); if(!place.ok) return place;
      if(team&&!await offering(b,agentId,model))return err(denied());
      const window=await adapters.targetWindow(b.workerId,agentId,model);
      if(Buffer.byteLength(input.text)>65536) return err(conflict('消息超过字节上限'));
      try { if(window!==null) buildAgentHandoffHistory({sourceSessionId:b.sessionId,cursor:session.lastSeq,entries:[],deliveries:[],windowTokens:window,currentText:input.text}); } catch { return err(conflict('消息超出目标模型窗口')); }
      let sendSession=source;
      if(!team&&(b.agentId!==agentId||b.model!==model)) {
        const plan=await prepareDerivedSession(deps,{projectId:b.projectId,workspaceId:b.workspaceId,workerId:b.workerId,agentId,model,options:{},actor:a,...(place.value.protocol?{hubProtocol:place.value.protocol}:{})});
        if(!plan.ok) return plan;
        sendSession=plan.value.session;
        if(sendSession.taskId!==null||sendSession.workerId!==b.workerId||sendSession.workspaceId!==b.workspaceId||sendSession.agentId!==agentId||sendSession.model!==model||Object.keys(sendSession.options).length) return err(changed());
      }
      if(!team) {const sendAllowed=await authorizeSession(deps.access,a,place.value.project,sendSession,'session.prompt'); if(!sendAllowed.ok) return sendAllowed;}
      let policyId:string|null=null, historyHash:string|null=null;
      if(input.disclosure==='with-history') {
        policyId=policy(b,agentId,model);
        const projection=await history(a,b,agentId,model,session.lastSeq,input.text,policyId);
        if(!projection) return err(conflict('历史不可用，请明确选择不带历史继续'));
        historyHash=createHash('sha256').update(projection,'utf8').digest('hex');
        if(input.usePreviousConsent&&(!policyId||!records.allowsHistory(consent(b,agentId,model,session.lastSeq,policyId,a.user.id)))) return err(conflict('历史授权已变化，请重新确认'));
      }
      const disclosure={mode:input.disclosure,sourceSessionId:input.disclosure==='with-history'?b.sessionId:null,sourceBindingId:input.disclosure==='with-history'?b.bindingId:null,sourceCursor:input.disclosure==='with-history'?session.lastSeq:null,policyId,historyHash,recipientScope:'exact-source-cursor'};
      const check=tf??fence(v,a);
      const result=records.submit({accountId:a.user.id,threadId,projectId:b.projectId,messageId:input.messageId,turnId:`turn_${randomUUID()}`,deliveryId:`dlv_${randomUUID()}`,text:input.text,agentId,model,disclosure,explicitHistoryConsent:input.disclosure==='with-history'&&!input.usePreviousConsent,...(automation?{automationKey:automation.key}:{})},()=>check()&&(!automation||automation.allowed()));
      if(result.kind==='accepted'||result.kind==='replay') return ok({receipt:receipt(result.head)});
      return err(changed());
    },
    async check(binding:Binding,deliveryId:string) {
      if(!records.allows(binding.sessionId,deliveryId)) return err(denied());
      const head=records.byDelivery(binding.sessionId,deliveryId);
      if(head&&records.isTeamBinding(binding.sessionId)) {
        const v=version(),a=await actor(head.accountId),team=access(head.accountId,binding.threadId);
        if(!a||!team)return err(denied());
        const tf=teamFence(v,a,binding,head.agentId,head.model,team.teamId),session=await deps.sessions.byId(asSessionId(binding.sessionId));
        if(!tf()||!session||!launch.validReport(binding,session)||!(await launch.teamPlacement(binding,head.agentId,head.model,team.teamId)).ok||!await offering(binding,head.agentId,head.model))return err(denied());
        if(head.disclosure.mode==='with-history') {
          const d=head.disclosure,source=d.sourceSessionId&&store.threadLaunch.bySession(d.sourceSessionId);
          if(!source||source.threadId!==binding.threadId||source.bindingId!==d.sourceBindingId||d.sourceCursor===null)return err(denied());
          const text=await history(a,source,head.agentId,head.model,d.sourceCursor,head.text,d.policyId), delivered=await adapters.actualPayloadText?.(binding.sessionId,deliveryId);
          if(!text||createHash('sha256').update(text,'utf8').digest('hex')!==d.historyHash||delivered!==text)return err(denied());
        }
        return tf()?ok(()=>tf()&&records.allows(binding.sessionId,deliveryId)):err(changed());
      }
      const checked=await launch.check(binding,deliveryId); if(!checked.ok) return checked;
      if(!await offering(binding,binding.agentId,binding.model)) return err(denied());
      if(head?.disclosure.mode==='with-history') {
        const d=head.disclosure, source=d.sourceSessionId&&store.threadLaunch.bySession(d.sourceSessionId), a=await actor(head.accountId);
        if(!a||!source||source.threadId!==binding.threadId||source.bindingId!==d.sourceBindingId||d.sourceCursor===null) return err(denied());
        const text=await history(a,source,head.agentId,head.model,d.sourceCursor,head.text,d.policyId), delivered=await adapters.actualPayloadText?.(binding.sessionId,deliveryId);
        if(!text||createHash('sha256').update(text,'utf8').digest('hex')!==d.historyHash||delivered!==text) return err(denied());
      }
      return checked.value()?ok(()=>checked.value()&&records.allows(binding.sessionId,deliveryId)):err(changed());
    },
    async reconcile() {
      if(running) return; running=true;
      try { const batch=records.candidates(100,cursor); cursor=batch.length===100?batch[batch.length-1]!:''; for(const threadId of batch) {
        const b=records.activeBinding(threadId), original=records.originalBinding(threadId); if(!b||!original)continue;
        const granted=records.granted(threadId);
        if(granted&&records.automation(threadId,granted.turnId)&&adapters.automationAllowed&&!await adapters.automationAllowed(threadId,granted.deliveryId)) {
          records.cancelUnsent(threadId,granted.ordinal,deps.now(),()=>records.automation(threadId,granted.turnId)?.allowed===false);
        }
        if(granted&&granted.sessionId&&records.isTeamBinding(granted.sessionId)&&enrolled(threadId)) {
          const v=version(),a=await actor(granted.accountId),c=access(granted.accountId,threadId);
          const revoked=!a||!c?.canRead||!c.canSend||c.archived||!adapters.collaboration?.teamEnvironment(original,granted.agentId,granted.model);
          if(revoked) records.cancelUnsent(threadId,granted.ordinal,deps.now(),()=>{const current=access(granted.accountId,threadId);return version()===v&&enrolled(threadId)&&(!a||!current?.canRead||!current.canSend||current.archived||!adapters.collaboration?.teamEnvironment(original,granted.agentId,granted.model));});
        }
        const head=records.head(threadId); if(!head)continue;
        const automation=records.automation(threadId,head.turnId);
        if(automation&&adapters.automationAllowed)await adapters.automationAllowed(threadId,head.deliveryId);
        if(automation&&records.automation(threadId,head.turnId)?.allowed===false) {
          records.notSent(threadId,head.ordinal,()=>records.automation(threadId,head.turnId)?.allowed===false,deps.now());
          continue;
        }
        const v=version(), a=await actor(head.accountId), team=access(head.accountId,threadId);
        if(enrolled(threadId)&&(!a||!team||team.archived||!team.canRead||!team.canSend)) {
          records.notSent(threadId,head.ordinal,()=>{const c=access(head.accountId,threadId);return version()===v&&enrolled(threadId)&&(!c?.canRead||!c.canSend||c.archived||!a);},deps.now());
          continue;
        }
        if(!a) continue;
        const tf=team?teamFence(v,a,original,head.agentId,head.model,team.teamId):null;
        if(team&&!tf!()) {
          if(!adapters.collaboration?.teamEnvironment(original,head.agentId,head.model)) records.notSent(threadId,head.ordinal,()=>version()===v&&!adapters.collaboration?.teamEnvironment(original,head.agentId,head.model),deps.now());
          continue;
        }
        const current=await deps.sessions.byId(asSessionId(b.sessionId));
        const source=team?current:(head.disclosure.mode==='with-history'||b.agentId!==head.agentId||b.model!==head.model)?await sourceAllowed(a,b):current; if(!source) continue;
        const place=team?await launch.teamPlacement(original,head.agentId,head.model,team.teamId):await target(a,original,head.agentId,head.model); if(!place.ok||team&&!await offering(original,head.agentId,head.model)) continue;
        let decoratedText=head.text;
        if(head.disclosure.mode==='with-history') {
          const d=head.disclosure, src=d.sourceSessionId&&store.threadLaunch.bySession(d.sourceSessionId);
          if(!src||src.bindingId!==d.sourceBindingId||src.threadId!==threadId||d.sourceCursor===null) continue;
          const projected=await history(a,src,head.agentId,head.model,d.sourceCursor,head.text,d.policyId); if(!projected||createHash('sha256').update(projected,'utf8').digest('hex')!==d.historyHash) continue; decoratedText=projected;
        } else {
          const window=await adapters.targetWindow(original.workerId,head.agentId,head.model);
          try { if(window!==null) buildAgentHandoffHistory({sourceSessionId:b.sessionId,cursor:source.lastSeq,entries:[],deliveries:[],windowTokens:window,currentText:head.text}); } catch {continue;}
        }
        let dest:Binding|undefined;
        if(b.agentId===head.agentId&&b.model===head.model&&(!team||records.isTeamBinding(b.sessionId))) dest=b;
        let candidate;
        if(!dest) {
          const prepared=team?await prepareTeamThreadBinding(deps,{actor:a,teamId:team.teamId,projectId:original.projectId,workspaceId:original.workspaceId,workerId:original.workerId,root:original.root,agentId:head.agentId,model:head.model,stillAuthorized:tf!}):await prepareDerivedSession(deps,{projectId:original.projectId,workspaceId:original.workspaceId,workerId:original.workerId,agentId:head.agentId,model:head.model,options:{},actor:a,...(place.value.protocol?{hubProtocol:place.value.protocol}:{})});
          if(!prepared.ok) continue;
          candidate='session' in prepared.value?prepared.value.session:prepared.value;
          if(candidate.taskId!==null||candidate.workerId!==original.workerId||candidate.workspaceId!==original.workspaceId||candidate.agentId!==head.agentId||candidate.model!==head.model||Object.keys(candidate.options).length) continue;
          dest={...original,bindingId:`binding_${randomUUID()}`,sessionId:candidate.id,agentId:head.agentId,model:head.model,options:{}};
        }
        const targetSession=candidate??await deps.sessions.byId(asSessionId(dest.sessionId));
        if(!targetSession||!team&&!(await authorizeSession(deps.access,a,place.value.project,targetSession,'session.prompt')).ok) continue;
        if(!(tf??fence(v,a))()) continue;
        const event=automation?{kind:'prompt' as const,text:head.text,promptActor:'system' as const,clientMessageId:head.messageId}:{kind:'prompt' as const,text:head.text,promptActor:'account' as const,clientMessageId:head.messageId,author:{id:a.user.id,name:a.user.displayName}};
        const check=tf??fence(v,a);
        const promoted=records.promote({threadId,ordinal:head.ordinal,binding:dest,...(candidate?{candidate}:{}),event,decoratedText,now:deps.now(),fence:()=>check()&&(!automation||records.automation(threadId,head.turnId)?.allowed===true),team:!!team});
        if(promoted.kind==='promoted'&&promoted.head.seq!==null) {
          const updated=await deps.sessions.byId(asSessionId(dest.sessionId));
          if(updated) deps.stream.publish({sessionId:asSessionId(dest.sessionId),seq:promoted.head.seq,event,status:updated.status});
        }
      }} finally { running=false; }
    }
  };
}
export type ThreadDispatchService=ReturnType<typeof createThreadDispatchService>;
