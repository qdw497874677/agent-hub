import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi, mailedLink } from './login.ts';
import { expectThreadOffer } from './thread-worker-ready.ts';

test.afterAll(stopFakeWorker);

test('canonical Thread details configure and run a registered check only after its workspace is selected', async ({page,baseURL})=>{
  const root=mkdtempSync(join(tmpdir(),'thread-script-ui-'));
  try {
    execFileSync('git',['init','-q','-b','main',root]);
    execFileSync('git',['-C',root,'-c','user.name=Test','-c','user.email=test@example.invalid','commit','-q','--allow-empty','-m','initial']);
    await loginByApi(page);
    const workerId=await ensureFakeWorker(page,baseURL!);
    await expectThreadOffer(page.request,workerId,FAKE_AGENT_ID,'fake/m2');
    const headers={origin:baseURL!,'x-hub-csrf':(await page.context().cookies()).find(c=>c.name==='hub_csrf')!.value};
    const post=async (url:string,data:object)=>{const r=await page.request.post(url,{data,headers});expect(r.ok(),await r.text()).toBe(true);return r.json();};
    const project=await post('/api/projects',{name:'Thread script fixture',rootPath:root,workerId});
    const workspace=await post(`/api/projects/${project.id}/workspaces`,{kind:'long_lived',mode:'link',path:root,workerId});
    const draft={projectId:project.id,workspaceId:workspace.id,workerId,agentId:FAKE_AGENT_ID,model:'fake/m2',options:{},text:'script fixture',attachmentIds:[]};
    const draftId=`script-ui-${Date.now()}`;
    const saved=await page.request.put(`/api/me/thread-drafts/${draftId}`,{data:{body:draft,baseRevision:0},headers});
    expect(saved.ok(),await saved.text()).toBe(true);
    const {receipt}=await post('/api/threads/launch',{...draft,draftId,revision:(await saved.json()).draft.revision,commandId:`cmd-${draftId}`});
    await page.goto(`/#/threads/${receipt.threadId}`);
    await page.getByRole('button',{name:'对话详情',exact:true}).click();
    const scripts=page.getByRole('region',{name:'项目脚本'});
    await scripts.getByRole('button',{name:'添加脚本'}).click();
    await scripts.getByLabel('脚本命令，一行一条').fill('printf worked > canonical-proof; printf done');
    await scripts.getByRole('button',{name:'保存'}).click();
    const run=scripts.getByRole('button',{name:'运行 检查 1',exact:true});
    await expect(run).toBeDisabled();
    await scripts.getByLabel('运行目标仓库').selectOption(workspace.id);
    expect(existsSync(join(root,'canonical-proof'))).toBe(false);
    await run.click();
    await expect(scripts.getByRole('status')).toContainText('退出码：0');
    expect(readFileSync(join(root,'canonical-proof'),'utf8')).toBe('worked');
  } finally {stopFakeWorker();rmSync(root,{recursive:true,force:true});}
});

test('task conversation: explicit group member receives the configured script, never the other repository', async ({ page, browser, baseURL }) => {
  test.setTimeout(120_000);
  const root = mkdtempSync(join(tmpdir(), 'thread-scripts-'));
  try {
    await loginByApi(page);
    const workerId = await ensureFakeWorker(page, baseURL!,FAKE_AGENT_ID,{env:{WORKER_GROUPS_DIR:join(root,'groups')}});
    const account=await (await page.request.get('/api/auth/state')).json() as {user:{id:string}};
    const csrf = (await page.context().cookies()).find(c => c.name === 'hub_csrf')!.value;
    const headers = { origin: baseURL!, 'x-hub-csrf': csrf, 'x-hub-expected-account':account.user.id };
    const post = async (url:string, data:unknown, expected=201) => {
      const response = await page.request.post(url, { data, headers });
      expect(response.status(), await response.text()).toBe(expected);
      return response.json();
    };
    const repos = ['alpha','beta'].map(name => ({ name, url:`https://example.invalid/acme/${name}.git`, defaultBranch:'main' }));
    const projectRoot=join(root,'project'); mkdirSync(projectRoot);
    for(const repo of repos) {
      const dir=join(root,repo.name); mkdirSync(dir);
      const git=(...args:string[])=>execFileSync('git',['-C',dir,...args],{stdio:'ignore'});
      git('init','-q','-b','main'); git('-c','user.email=e2e@example.invalid','-c','user.name=e2e','commit','-q','--allow-empty','-m','init');
      git('remote','add','origin',repo.url);
    }
    const project=await post('/api/projects',{name:`scripts ${Date.now()}`,rootPath:projectRoot,workerId}) as {id:string};
    const patched=await page.request.patch(`/api/projects/${project.id}`,{data:{repos},headers});
    expect(patched.status(),await patched.text()).toBe(200);
    const configured=await patched.json() as {repos:{id:string;name:string}[]};
    const ids=repos.map(repo=>configured.repos.find(item=>item.name===repo.name)!.id);
    const primary=await page.request.patch(`/api/projects/${project.id}`,{data:{primaryRepoId:ids[0]},headers});
    expect(primary.status(),await primary.text()).toBe(200);
    for(const repo of repos) await post('/api/workspaces',{workerId,mode:'link',path:join(root,repo.name),repoUrl:repo.url,branch:'main',name:repo.name,projectId:project.id});
    const task=await post('/api/tasks',{projectId:project.id,title:'scripts'}) as {id:string};
    const group=await post(`/api/projects/${project.id}/workspace-groups`,{taskId:task.id,workerId,repoIds:ids}) as {id:string;state:string;members:{workspaceId:string;name:string;state:string}[]};
    expect(group.state).toBe('ready'); expect(group.members).toHaveLength(2);
    const session=await post('/api/sessions/derive',{taskId:task.id,agentId:FAKE_AGENT_ID,model:'',groupId:group.id,workerId}) as {id:string;workspaceId:string};
    const alpha=group.members.find(m=>m.name==='alpha')!, beta=group.members.find(m=>m.name==='beta')!;
    expect(session.workspaceId).toBe(alpha.workspaceId);
    const views=await (await page.request.get(`/api/projects/${project.id}/workspaces`)).json() as {workspace:{id:string;path:string}}[];
    const betaWorkspace=views.find(v=>v.workspace.id===beta.workspaceId)!.workspace;
    const alphaWorkspace=views.find(v=>v.workspace.id===alpha.workspaceId)!.workspace;
    const url=`/api/sessions/${session.id}/project-scripts`;
    const before=await page.request.get(url,{headers}); expect(before.status(),await before.text()).toBe(200);
    const initial=await before.json() as {revision:number};
    expect(existsSync(join(betaWorkspace.path,'script-marker'))).toBe(false);
    const save=await page.request.put(url,{data:{revision:initial.revision,checks:["printf selected > script-marker; printf result; exit 7"]},headers});
    expect(save.status(),await save.text()).toBe(200);
    const saved=await save.json() as {revision:number};
    const target={revision:saved.revision,scriptId:'check-0',workerId,workspaceId:beta.workspaceId};
    const permissions={'project.read':'team','task.read':'team','session.read':'team','worker.use':'team','worker.read':'team','workspace.files.read':'team'};
    const makeReader=async(tag:string,extra:Record<string,string>)=>{
      const role=await post('/api/team/roles',{name:`${tag}-${Date.now()}`,permissions:{...permissions,...extra}}) as {key:string};
      const email=`${tag}-${Date.now()}@example.invalid`;
      await post('/api/team/invites',{email,role:'member'});
      const token=new URL((await mailedLink(email,'invite')).replace('#/invite?','?')).searchParams.get('token');
      const context=await browser.newContext();
      const accepted=await context.request.post('/api/auth/invite/accept',{data:{token,password:'isolated-test-password-123',displayName:tag}});
      expect(accepted.ok(),await accepted.text()).toBe(true);
      const team=await (await page.request.get('/api/team')).json() as {members:{id:string;email:string}[]};
      const id=team.members.find(m=>m.email===email)!.id;
      const changed=await page.request.put(`/api/team/members/${id}/role`,{data:{role:role.key},headers}); expect(changed.ok(),await changed.text()).toBe(true);
      const tokenCsrf=(await context.cookies()).find(c=>c.name==='hub_csrf')!.value;
      return {context,id,role:role.key,headers:{origin:baseURL!,'x-hub-csrf':tokenCsrf,'x-hub-expected-account':id}};
    };
    const editor=await makeReader('script-editor',{'project.update':'team'});
    const runner=await makeReader('script-runner',{'project.scripts.run':'team'});
    try {
      const editorView=await editor.context.request.get(url,{headers:editor.headers}); expect(editorView.status(),await editorView.text()).toBe(200);
      expect(await editorView.json()).toMatchObject({canConfigure:true,canRun:false,scripts:[{command:'printf selected > script-marker; printf result; exit 7'}]});
      const runnerView=await runner.context.request.get(url,{headers:runner.headers}); expect(runnerView.status(),await runnerView.text()).toBe(200);
      const visible=await runnerView.json(); expect(visible).toMatchObject({canConfigure:false,canRun:true}); expect(visible.scripts[0].command).toBeUndefined();
      expect((await editor.context.request.post(`${url}/run`,{data:target,headers:editor.headers})).status()).toBe(403);
      expect((await runner.context.request.put(url,{data:{revision:saved.revision,checks:['false']},headers:runner.headers})).status()).toBe(403);
      expect((await runner.context.request.get(url,{headers:{...runner.headers,'x-hub-expected-account':editor.id}})).status()).toBe(403);
      expect(existsSync(join(betaWorkspace.path,'script-marker'))).toBe(false);
      const ran=await runner.context.request.post(`${url}/run`,{data:target,headers:runner.headers});
      expect(ran.status(),await ran.text()).toBe(200);
      expect(await ran.json()).toMatchObject({revision:saved.revision,workspaceId:beta.workspaceId,workerId,exitCode:7,timedOut:false,output:'result'});
      expect(readFileSync(join(betaWorkspace.path,'script-marker'),'utf8')).toBe('selected');
      rmSync(join(betaWorkspace.path,'script-marker'));
      // Keep the panel open through a real account role change. Losing configure
      // must erase the unsaved command, even though run remains authorized.
      const both=await post('/api/team/roles',{name:`script-both-${Date.now()}`,permissions:{...permissions,'project.update':'team','project.scripts.run':'team'}}) as {key:string};
      const changeRole=async(role:string)=>{
        const response=await page.request.put(`/api/team/members/${editor.id}/role`,{data:{role},headers});
        expect(response.ok(),await response.text()).toBe(true);
      };
      await changeRole(both.key);
      const editorPage=await editor.context.newPage();
      await editorPage.goto(`/#/p/${project.id}/focus/${session.id}`);
      await editorPage.getByRole('button',{name:'对话详情',exact:true}).click();
      const panel=editorPage.getByRole('region',{name:'项目脚本'});
      await panel.getByRole('button',{name:'配置脚本'}).click();
      const command=panel.getByLabel('脚本命令，一行一条');
      await expect(command).toHaveValue('printf selected > script-marker; printf result; exit 7');
      await command.fill('unsaved local edit');
      await changeRole(runner.role);
      await editorPage.evaluate(()=>window.dispatchEvent(new Event('focus')));
      await expect(command).toHaveCount(0);
      await expect(panel.getByRole('button',{name:'配置脚本'})).toHaveCount(0);
      await expect(panel.getByRole('button',{name:'运行 检查 1',exact:true})).toBeVisible();
      expect((await editor.context.request.put(url,{data:{revision:saved.revision,checks:['false']},headers:editor.headers})).status()).toBe(403);
      expect(existsSync(join(betaWorkspace.path,'script-marker'))).toBe(false);
    } finally {await editor.context.close();await runner.context.close();}
    for(const bad of [{...target,revision:initial.revision},{...target,workerId:'wrong-worker'},{...target,workspaceId:'unknown'}]) {
      const rejected=await page.request.post(`${url}/run`,{data:bad,headers}); expect(rejected.ok()).toBe(false);
    }
    expect(existsSync(join(alphaWorkspace.path,'script-marker'))).toBe(false);
    expect(existsSync(join(betaWorkspace.path,'script-marker'))).toBe(false);
    const ran=await page.request.post(`${url}/run`,{data:target,headers});
    expect(ran.status(),await ran.text()).toBe(200);
    expect(await ran.json()).toMatchObject({revision:saved.revision,workspaceId:beta.workspaceId,workerId,exitCode:7,timedOut:false,output:'result'});
    expect(readFileSync(join(betaWorkspace.path,'script-marker'),'utf8')).toBe('selected');
    expect(existsSync(join(alphaWorkspace.path,'script-marker'))).toBe(false);
    expect(existsSync(join(root,'alpha','script-marker'))).toBe(false);
    expect(existsSync(join(root,'beta','script-marker'))).toBe(false);
  } finally { rmSync(root,{recursive:true,force:true}); }
});
