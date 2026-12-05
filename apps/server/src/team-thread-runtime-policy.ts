import { teamThreadRoutesConflict, type TeamThreadEnvironment as WorkerEnvironment, type WorkerCommand } from '@agent-hub/domain';
import { isAbsolute, normalize } from 'node:path';

export type TeamThreadEnvironment = WorkerEnvironment & { readonly workspaceRoot:string };
export type TeamThreadEnvironmentKey = Pick<TeamThreadEnvironment,'teamId'|'projectId'|'workspaceId'|'workerId'|'workspaceRoot'|'agentId'|'model'>;
const keys=['teamId','projectId','workspaceId','workerId','workspaceRoot','agentId','model','imageId','volumeName'] as const;
const valid=(value:unknown):value is string=>typeof value==='string' && value.length>0 && value.length<=512 && value===value.trim() && !value.includes('*') && !value.includes('\0');
const key=(v:TeamThreadEnvironmentKey)=>JSON.stringify([v.teamId,v.projectId,v.workspaceId,v.workerId,v.workspaceRoot,v.agentId,v.model]);

/** Undefined configuration is an empty allowlist; any malformed or duplicate tuple invalidates it all. */
export function parseTeamThreadEnvironments(raw:string|undefined):readonly TeamThreadEnvironment[]|null {
  if(raw===undefined)return [];
  if(Buffer.byteLength(raw)>131072)return null;
  try {
    const rows:unknown=JSON.parse(raw);
    if(!Array.isArray(rows)||rows.length>1000)return null;
    const result:TeamThreadEnvironment[]=[];
    for(const value of rows) {
      if(!value||typeof value!=='object'||Array.isArray(value))return null;
      const r=value as Record<string,unknown>;
      if(Object.keys(r).length!==keys.length||keys.some(k=>!valid(r[k]))||!isAbsolute(r.workspaceRoot as string)||r.workspaceRoot==='/'||normalize(r.workspaceRoot as string)!==r.workspaceRoot)return null;
      const env=r as TeamThreadEnvironment;
      if(result.some(other=>teamThreadRoutesConflict(other,env)))return null;
      result.push(env);
    }
    return result;
  } catch {return null;}
}

export function findTeamThreadEnvironment(rows:readonly TeamThreadEnvironment[]|null,input:TeamThreadEnvironmentKey):TeamThreadEnvironment|null {
  return rows?.find(row=>key(row)===key(input))??null;
}

/** Project only frozen, isolated fields; caller must authorize head and environment again immediately before sending. */
export function teamThreadStart(command:Extract<WorkerCommand,{kind:'start_session'}>, environment:TeamThreadEnvironment, deliveryId:string):Extract<WorkerCommand,{kind:'start_session'}>|null {
  if(!deliveryId||command.threadDeliveryId!==deliveryId||command.taskId!==null||command.workerId!==environment.workerId||command.agentId!==environment.agentId||command.workspaceRoot!==environment.workspaceRoot||command.options.model!==environment.model||Object.keys(command.options).some(k=>k!=='model')||
     (command.resume!==null&&command.resume.agentSessionRef!==null)||command.branch||command.branchAttemptId||command.requireModelResume||command.requireModelResumeCutover||command.tools||command.provider||command.mcp?.length||command.assetIds?.length||(command.assetDigests&&Object.keys(command.assetDigests).length))return null;
  const {workspaceRoot,...wire}=environment;
  return {kind:'start_session',sessionId:command.sessionId,workerId:environment.workerId,taskId:null,agentId:environment.agentId,workspaceRoot,origin:command.origin,resume:null,options:{model:environment.model},startAttemptId:command.startAttemptId??crypto.randomUUID(),threadDeliveryId:deliveryId,teamThreadEnvironment:wire};
}
