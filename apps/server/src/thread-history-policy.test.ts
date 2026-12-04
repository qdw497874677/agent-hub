import assert from 'node:assert/strict';
import { test } from 'node:test';
import { threadHistoryPolicy } from './thread-history-policy.ts';

test('history policy binds the two exact recipients, project, Worker and revision; invalid rules fail closed', () => {
  const pair = {projectId:'p', workerId:'w', sourceAgentId:'opencode', sourceModel:'native/model', targetAgentId:'codex', targetModel:'other/model'};
  const rule = {...pair, revision:'first'};
  const policy = threadHistoryPolicy(JSON.stringify([rule]));
  const id = policy(pair);
  assert.match(id!, /^[a-f0-9]{64}$/);
  for (const key of Object.keys(pair)) assert.equal(policy({...pair,[key]:'another'}),null);
  assert.notEqual(id,threadHistoryPolicy(JSON.stringify([{...rule,revision:'second'}]))(pair));
  for (const input of [undefined,'','[]','null','not JSON',JSON.stringify([rule,rule]),JSON.stringify([{...rule,workerId:'*'}]),JSON.stringify([{...rule,extra:true}])]) {
    assert.equal(threadHistoryPolicy(input)(pair),null);
  }
});
