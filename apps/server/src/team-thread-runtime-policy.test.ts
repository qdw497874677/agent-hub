import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { asSessionId, type WorkerCommand } from '@agent-hub/domain';
import { findTeamThreadEnvironment, parseTeamThreadEnvironments, teamThreadStart } from './team-thread-runtime-policy.ts';

test('team environment configuration is exact, bounded and fails closed as a whole',()=>{
  const row={teamId:'team',projectId:'project',workspaceId:'workspace',workerId:'worker',workspaceRoot:'/isolated',agentId:'agent',model:'model',imageId:'image',volumeName:'volume'};
  const key={teamId:row.teamId,projectId:row.projectId,workspaceId:row.workspaceId,workerId:row.workerId,workspaceRoot:row.workspaceRoot,agentId:row.agentId,model:row.model};
  assert.deepEqual(parseTeamThreadEnvironments(undefined),[]);
  const rows=parseTeamThreadEnvironments(JSON.stringify([row]));
  assert.deepEqual(findTeamThreadEnvironment(rows,key),row);
  assert.equal(findTeamThreadEnvironment(rows,{...key,teamId:'other'}),null);
  const two=[row,{...row,model:'second',imageId:'other-image'}];
  assert.equal(parseTeamThreadEnvironments(JSON.stringify(two))?.length,2);
  for (const other of [{...row,projectId:'different'}, {...row,workspaceRoot:'/different'}, {...row,volumeName:'different'}, {...row,imageId:'ambiguous'}]) {
    assert.equal(parseTeamThreadEnvironments(JSON.stringify([row,other])),null);
  }
  assert.equal(parseTeamThreadEnvironments(JSON.stringify([row,{...row,workerId:'another-machine'}]))?.length,2);
  for(const value of ['bad','{}',JSON.stringify([row,row]),JSON.stringify([{...row,model:'*'}]),JSON.stringify([{...row,workspaceRoot:'/'}]),JSON.stringify([{...row,workspaceRoot:'/safe/../outside'}]),JSON.stringify([{...row,extra:'secret'}]),JSON.stringify([row,{...row,imageId:''}])]) assert.equal(parseTeamThreadEnvironments(value),null);
});

test('restart-safe start projection refuses untagged, personal credentials, host extras and native resumes',()=>{
  const environment={teamId:'team',projectId:'project',workspaceId:'workspace',workerId:'worker',workspaceRoot:'/isolated',agentId:'agent',model:'model',imageId:'image',volumeName:'volume'};
  const command:Extract<WorkerCommand,{kind:'start_session'}>={kind:'start_session',sessionId:asSessionId('session'),workerId:'worker',taskId:null,agentId:'agent',workspaceRoot:'/isolated',origin:{kind:'derive'},resume:{agentSessionRef:null,cursor:0},options:{model:'model'},threadDeliveryId:'delivery'};
  assert.equal(teamThreadStart({...command,threadDeliveryId:undefined},environment,'delivery'),null);
  assert.equal(teamThreadStart({...command,provider:{apiKey:'personal'} as never},environment,'delivery'),null);
  assert.equal(teamThreadStart({...command,tools:{token:'personal'} as never},environment,'delivery'),null);
  assert.equal(teamThreadStart({...command,mcp:[{} as never]},environment,'delivery'),null);
  assert.equal(teamThreadStart({...command,assetIds:['private']},environment,'delivery'),null);
  assert.equal(teamThreadStart({...command,options:{model:'model',sandbox:'host'}},environment,'delivery'),null);
  assert.equal(teamThreadStart({...command,resume:{agentSessionRef:'native',cursor:1}},environment,'delivery'),null);
  const safe=teamThreadStart(command,environment,'delivery');assert.ok(safe);
  assert.equal(safe.resume,null);assert.ok(safe.startAttemptId);assert.equal(safe.provider,undefined);assert.equal(safe.tools,undefined);assert.equal(safe.mcp,undefined);assert.equal(safe.assetIds,undefined);
  assert.deepEqual(safe.teamThreadEnvironment,{teamId:'team',projectId:'project',workspaceId:'workspace',workerId:'worker',agentId:'agent',model:'model',imageId:'image',volumeName:'volume'});
});
