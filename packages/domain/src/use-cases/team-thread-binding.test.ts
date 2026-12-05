import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asLoginId, asUserId, type Principal } from '../account.ts';
import { createProject } from '../project.ts';
import { inMemoryDeps } from '../testing/in-memory.ts';
import { newWorkspace } from '../workspace.ts';
import { prepareTeamThreadBinding } from './team-thread-binding.ts';

test('团队执行能力只准备确切项目目录的会话，不派发、不给作者整机权限', async () => {
  const { deps, workers, dispatched } = inMemoryDeps();
  const p = createProject({ name:'研发', now:1, teamId:'team-a' });
  assert.ok(p.ok);
  await deps.projects.save(p.value);
  const w = newWorkspace({ projectId:p.value.id, teamId:'team-a', workerId:'remote', path:'/srv/team-project', kind:'long_lived', source:'linked', now:1 });
  assert.ok(w.ok);
  await deps.workspaces.save(w.value);
  await deps.workspaces.claim({ projectId:p.value.id, workspaceId:w.value.id, linkedBy:null, linkedAt:1 });
  workers.push({workerId:'remote', label:'工作环境', origin:'remote', state:'online', agentIds:['agent'], agentModels:[{agentId:'agent',models:['m1'],defaultModel:'m1',readiness:{state:'ready'}}]});
  const actor:Principal = { user:{id:asUserId('writer'),teamId:null,role:'member',email:'writer@example.test',displayName:'小李',passwordHash:null,emailVerifiedAt:1,disabledAt:null,deletedAt:null,clusterAdmin:false,createdAt:1},loginId:asLoginId('test') };
  const request = { actor, teamId:'team-a', projectId:p.value.id, workspaceId:w.value.id, workerId:'remote', root:w.value.path, agentId:'agent', model:'m1', stillAuthorized:()=>true };
  const prepared = await prepareTeamThreadBinding(deps, request);
  assert.ok(prepared.ok);
  assert.equal(prepared.value.createdBy,actor.user.id);
  assert.equal(prepared.value.taskId,null);
  assert.deepEqual(prepared.value.assetIds,[]);
  for (const change of [{root:'/other'}, {teamId:'team-b'}, {model:'hub-personal/m1'}, {workerId:'local'}, {stillAuthorized:()=>false}]) {
    assert.equal((await prepareTeamThreadBinding(deps,{...request,...change})).ok,false);
  }
  assert.deepEqual(dispatched,[]);
});
