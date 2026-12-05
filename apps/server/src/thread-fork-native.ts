import type { ThreadForkRecords } from '@agent-hub/storage-sqlite';
import type { FrozenFork, ForkTarget } from './thread-fork-context.ts';

/** Production native fork is currently unsupported: no installed adapter proves
 * this capability or connects its result to the ordinary first-delivery queue.
 * A ready trusted Worker adapter must prove source/target Worker and recipient
 * scope, an exact anchor inclusive of the frozen terminal event, visibility of
 * every copied native item to that recipient, and a distinct resulting identity.
 * It must identify attempts durably, report unsupported only with no side effect,
 * and reconcile uncertain attempts by read-only lookup without issuing another
 * fork. Its integration must use that identity for the ordinary first delivery,
 * with live authorization checked again; opening alone must never invoke it.
 * An ACP fork flag alone proves none of these properties. */
export type NativeForkPoint={workerId:string;sourceNativeRef:string;anchor:string;endedSeq:number;deliveryId:string};
export type NativeForkRequest={attemptId:string;frozen:FrozenFork;target:ForkTarget;point:NativeForkPoint};
export type NativeForkReply=
  | {kind:'native';attemptId:string;workerId:string;sourceNativeRef:string;anchor:string;endedSeq:number;deliveryId:string;nativeRef:string}
  | {kind:'unsupported';attemptId:string;sideEffect:'none'}
  | {kind:'unknown'};
export type NativeForkWorker={
  /** Read-only; null means no verifiable exact native capability. */
  capability(frozen:FrozenFork,target:ForkTarget):Promise<NativeForkPoint|null>;
  fork(request:NativeForkRequest):Promise<NativeForkReply>;
  /** Read-only lookup of the original attempt. Must never repeat fork. */
  reconcile(request:NativeForkRequest):Promise<NativeForkReply>;
};

/** Native is not connected to the ordinary delivery queue yet. Call only from a
 * trusted execution integration that can use nativeRef as that exact first
 * execution, never from open/receipt and never from a SQLite transaction. */
export function createNativeForkAttempt(records:ThreadForkRecords,worker:NativeForkWorker,authorize:(f:FrozenFork,t:ForkTarget)=>Promise<(()=>boolean)|null>) {
  const matches=(f:FrozenFork,t:ForkTarget,p:NativeForkPoint)=>p.workerId===f.source.workerId&&p.workerId===t.workerId&&!!p.sourceNativeRef&&!!p.anchor&&p.endedSeq===f.boundary.endedSeq&&p.deliveryId===f.boundary.deliveryId;
  const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
  const exactRecord=(f:FrozenFork,t:ForkTarget)=>{const r=records.read(t.threadId);return r&&same(r.frozen,f)&&same(r.target,t)?r:null;};
  function settle(req:NativeForkRequest,reply:NativeForkReply) {
    if(reply.kind==='unsupported'&&reply.attemptId===req.attemptId&&reply.sideEffect==='none')return records.settleNative(req.target.threadId,req.attemptId,{kind:'unsupported'})?'unsupported' as const:'unknown' as const;
    if(reply.kind==='native'&&reply.attemptId===req.attemptId&&reply.workerId===req.point.workerId&&reply.sourceNativeRef===req.point.sourceNativeRef&&reply.anchor===req.point.anchor&&reply.endedSeq===req.point.endedSeq&&reply.deliveryId===req.point.deliveryId&&reply.nativeRef&&reply.nativeRef!==reply.sourceNativeRef) {
      return records.settleNative(req.target.threadId,req.attemptId,{kind:'native',nativeRef:reply.nativeRef,sourceNativeRef:reply.sourceNativeRef})?'native' as const:'unknown' as const;
    }
    return 'unknown' as const;
  }
  return {
    async attempt(frozen:FrozenFork,target:ForkTarget,attemptId:string) {
      const current=exactRecord(frozen,target);if(!current||current.state!=='pending')return {kind:'unknown' as const};
      const fence=await authorize(frozen,target);if(!fence||!fence())return {kind:'unavailable' as const};
      let point:NativeForkPoint|null;try{point=await worker.capability(frozen,target);}catch{return {kind:'unknown' as const};}
      if(!point)return {kind:'unsupported' as const};
      if(!matches(frozen,target,point)||!fence())return {kind:'unavailable' as const};
      const request={attemptId,frozen,target,point};
      if(!records.claimNativePoint(frozen,target,attemptId,point,fence))return {kind:'unknown' as const};
      try{return {kind:settle(request,await worker.fork(request)),request};}catch{return {kind:'unknown' as const,request};}
    },
    async reconcile(request:NativeForkRequest) {
      const r=exactRecord(request.frozen,request.target);
      if(!r||r.state!=='native-unknown'||r.attemptId!==request.attemptId||!matches(request.frozen,request.target,request.point)||!same(records.nativePoint(request.target.threadId,request.attemptId),request.point))return 'unknown' as const;
      const fence=await authorize(request.frozen,request.target);if(!fence||!fence())return 'unknown' as const;
      try {const reply=await worker.reconcile(request);return fence()?settle(request,reply):'unknown' as const;}catch{return 'unknown' as const;}
    },
  };
}
