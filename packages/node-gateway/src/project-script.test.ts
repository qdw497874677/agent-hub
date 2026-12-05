import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rename, rm, readFile, access } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createGitWorkspace } from './git-workspace.ts';

test('project script runs only in the attested repository; a replaced path fails closed', async t => {
  const root=await mkdtemp(join(tmpdir(),'project-script-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const a=join(root,'a'), b=join(root,'b'), groups=join(root,'groups');
  await mkdir(a); await mkdir(b); await mkdir(join(groups,'planned-worktrees'),{recursive:true});
  for(const path of [a,b]) {
    execFileSync('git',['init','-q',path]);
    execFileSync('git',['-C',path,'-c','user.name=Test','-c','user.email=test@example.invalid','commit','-q','--allow-empty','-m','init']);
  }
  const git=createGitWorkspace(async path=>path.startsWith(root+'/')?null:'outside roots',{groupsDir:groups});
  const proof=await git.inspectPlannedWorktree!({sourcePath:a,startRef:null});
  assert.equal(proof.ok,true); if(!proof.ok)return;
  const request={path:a,command:'printf chosen > marker; printf done; exit 7',timeoutMs:10000,expectedIdentity:proof.value.identity};
  const wrong=await git.runProjectScript!({...request,path:b});
  assert.equal(wrong.ok,false);
  const selected=await git.runProjectScript!(request);
  assert.equal(selected.ok,true); if(!selected.ok)return;
  assert.deepEqual(selected.value,{exitCode:7,output:'done',timedOut:false});
  assert.equal(await readFile(join(a,'marker'),'utf8'),'chosen');
  await assert.rejects(access(join(b,'marker')));
  const racing=createGitWorkspace(async path=>path.startsWith(root+'/')?null:'outside roots',{
    groupsDir:groups,
    beforeAnchoredScriptSpawn:async()=>{ await rename(a,join(root,'saved')); await rename(b,a); }
  });
  const raced=await racing.runProjectScript!({...request,command:'printf anchored > second-marker'});
  assert.equal(raced.ok,true);
  assert.equal(await readFile(join(root,'saved','second-marker'),'utf8'),'anchored');
  await assert.rejects(access(join(a,'second-marker')));
  const swapped=await git.runProjectScript!(request);
  assert.equal(swapped.ok,false);
  await assert.rejects(access(join(a,'marker')));
});
