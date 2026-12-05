import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test, expect, type Page, type APIResponse, type Browser, type Locator } from '@playwright/test';
import { ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { loginByApi, openRegistration, verifyByApi } from './login.ts';

type Collab = {teamId:string;projectId:string;version:number|null;stewardId:string;enrolled:boolean;canManage:boolean;canTransfer:boolean;environment:{state:string};members?:{accountId:string;scope:string}[]};
type EventRow = {event:{kind:string;text?:string;author?:{id:string;name:string}}};
async function json<T>(response:APIResponse, status=200):Promise<T> {
  expect(response.status(), `${response.url()} ${await response.text()}`).toBe(status);
  return response.json();
}
async function headers(page:Page, baseURL:string) {
  return {origin:baseURL,'x-hub-csrf':(await page.context().cookies()).find(c=>c.name==='hub_csrf')!.value};
}
async function confirmControl(page:Page, button:Locator, message:string, path:string) {
  const confirmation=page.waitForEvent('dialog');
  const response=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname===path);
  const click=button.click();
  const popup=await confirmation;
  expect(popup.type()).toBe('confirm'); expect(popup.message()).toBe(message);
  await popup.accept(); await click;
  return response;
}
async function register(browser:Browser, baseURL:string, width:number) {
  const context=await browser.newContext({baseURL,viewport:{width,height:844},isMobile:width===390,hasTouch:width===390});
  const page=await context.newPage();
  const email=`thread-${randomUUID()}@example.com`, password='e2e password 123';
  expect((await page.request.post('/api/auth/register',{data:{email,password}})).ok()).toBe(true);
  await verifyByApi(page.request,email);
  expect((await page.request.post('/api/auth/login',{data:{email,password}})).ok()).toBe(true);
  const {user}=await json<{user:{id:string;displayName:string}}>(await page.request.get('/api/auth/state'));
  return {context,page,email,user};
}

for (const width of [390,1280]) test.describe(`真实团队对话协作 ${width}px`,()=>{
  test.use({viewport:{width,height:844},isMobile:width===390,hasTouch:width===390});
  test('真实邀请、接受、移交和撤销不扩大底层项目权限',async({page,browser,baseURL})=>{
    test.skip(process.env.HUB_THREAD_MULTI_BINDING!=='1','requires managed Thread enrollment');
    test.setTimeout(120_000);
    const root=mkdtempSync(join(tmpdir(),'team-thread-real-'));
    let second:Awaited<ReturnType<typeof register>>|undefined, third:Awaited<ReturnType<typeof register>>|undefined;
    try {
      await openRegistration(baseURL);
      await loginByApi(page);
      const owner=(await json<{user:{id:string;displayName:string}}>(await page.request.get('/api/auth/state'))).user;
      second=await register(browser,baseURL!,width);
      third=await register(browser,baseURL!,width);
      const oh=await headers(page,baseURL!), sh=await headers(second.page,baseURL!), th=await headers(third.page,baseURL!);
      const post=(p:Page,h:Record<string,string>,url:string,data:object)=>p.request.post(url,{headers:h,data});
      // A real foreign project ensures the invitation never grants unrelated raw rights.
      const foreign=await json<{id:string}>(await post(third.page,th,'/api/projects',{name:'foreign private project'}),201);
      expect((await page.request.get(`/api/projects/${foreign.id}/canvas`)).status()).not.toBe(200);
      const workerId=await ensureFakeWorker(page,baseURL!);
      await expect.poll(async()=>{
        const workers=await json<{workerId:string;agentModels?:{agentId:string;models:string[];readiness?:{state:string}}[]}[]>(await page.request.get('/api/workers'));
        return workers.find(w=>w.workerId===workerId)?.agentModels?.some(a=>a.agentId==='fakeacp'&&a.readiness?.state==='ready'&&a.models.includes('fake/m2'))??false;
      },{timeout:30_000}).toBe(true);
      const project=await json<{id:string}>(await post(page,oh,'/api/projects',{name:`team thread ${width}`,rootPath:root,workerId}),201);
      const ws=await json<{id:string}>(await post(page,oh,`/api/projects/${project.id}/workspaces`,{workerId,kind:'long_lived',mode:'link',path:root}),201);
      const text=`collaboration real prompt ${randomUUID()}`;
      const draft={projectId:project.id,workspaceId:ws.id,workerId,agentId:'fakeacp',model:'fake/m2',options:{},text,attachmentIds:[]};
      const draftId=`collab-${randomUUID()}`;
      await json(await page.request.put(`/api/me/thread-drafts/${draftId}`,{headers:oh,data:{baseRevision:0,body:draft}}));
      const {receipt}=await json<{receipt:{threadId:string;sessionId:string}}>(await post(page,oh,'/api/threads/launch',{...draft,draftId,commandId:`cmd-${randomUUID()}`,revision:1}),202);
      const base=`/api/threads/${receipt.threadId}`, collab=`${base}/collaboration`;
      const snapshot=async(p:Page)=>json<Collab>(await p.request.get(collab));
      const events=async(p:Page)=>json<{events:EventRow[]}>(await p.request.get(`${base}/events?after=0`));
      await expect.poll(async()=>(await events(page)).events.some(e=>e.event.kind==='ended'),{timeout:40_000}).toBe(true);
      expect((await second.page.request.get(base)).status()).not.toBe(200);
      expect((await third.page.request.get(base)).status()).not.toBe(200);
      expect((await third.page.request.get(`/api/projects/${project.id}/canvas`)).status()).not.toBe(200);
      const initial=await snapshot(page);
      expect(initial).toMatchObject({enrolled:false,canManage:true,canTransfer:false,projectId:project.id});
      // A real protected schedule exists before enrollment. A passing empty-list
      // check after sharing must not be the result of an empty fixture.
      const protectedName=`private schedule ${randomUUID()}`;
      const later=new Date(Date.now()+180*86_400_000);
      const auto=`${base}/automations`;
      const ownerHeaders={...oh,'x-hub-expected-account':owner.id};
      const scheduled=await post(page,ownerHeaders,auto,{name:protectedName,prompt:'scheduled test only',
        cron:`0 0 ${later.getUTCDate()} ${later.getUTCMonth()+1} *`,timeZone:'UTC',selection:{agentId:'fakeacp',model:'fake/m2'}});
      const protectedId=(await json<{automation:{id:string}}>(scheduled)).automation.id;
      expect((await json<{automations:{id:string}[]}>(await page.request.get(auto,{headers:ownerHeaders}))).automations.map(a=>a.id)).toContain(protectedId);
      await page.goto(`/#/threads/${receipt.threadId}`);
      await page.getByRole('button',{name:'邀请协作'}).click();
      const dialog=page.getByRole('dialog');
      await expect(dialog.getByText('尚无已验证团队执行环境，成员暂不能发送。')).toBeVisible();
      await dialog.getByLabel('邮箱或账号 ID').fill(second.email);
      await dialog.getByLabel('权限').selectOption('write');
      const sent=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname===`${collab}/invites`);
      await dialog.getByRole('button',{name:'确认邀请'}).click();
      expect((await sent).status()).toBe(200);
      // First enrollment changes the host from the project workbench to the
      // standalone team Thread. Subsequent controls must be on the new host.
      await expect(page.getByRole('heading',{name:'团队对话',exact:true})).toBeVisible();
      expect((await second.page.request.get(base)).status()).not.toBe(200);
      expect((await json<{threads:unknown[]}>(await second.page.request.get('/api/me/thread-collaboration/threads'))).threads).toEqual([]);
      await second.page.goto('/#/home');
      const inbox=second.page.getByRole('region',{name:'协作邀请'});
      await expect(inbox.getByRole('button',{name:'接受邀请'})).toBeVisible();
      await inbox.getByRole('button',{name:'接受邀请'}).click();
      await expect(second.page).toHaveURL(new RegExp(`#/threads/${receipt.threadId}$`));
      const shared=await snapshot(page);
      expect(shared.canTransfer).toBe(true);
      expect(shared.members).toContainEqual({accountId:second.user.id,scope:'write'});
      // Reopen to load the accepted member and the current version in the real panel.
      await expect(dialog).toHaveCount(0);
      await page.getByRole('button',{name:'邀请协作'}).click();
      await expect(dialog.getByText(second.user.id,{exact:false})).toBeVisible();
      const sharedRows=(await events(second.page)).events.filter(r=>r.event.kind==='prompt');
      expect(sharedRows).toHaveLength(1);
      expect(sharedRows[0]!.event).toMatchObject({text,author:{id:owner.id,name:owner.displayName}});
      const row=second.page.getByRole('article').filter({hasText:text});
      await expect(row).toHaveCount(1);
      await expect(row.getByRole('heading',{name:owner.displayName,exact:true})).toBeVisible();
      expect((await json<{thread:{canSend:boolean}}>(await second.page.request.get(base))).thread.canSend).toBe(false);
      await expect(second.page.getByText('此对话为只读。')).toBeVisible();
      await expect(second.page.getByLabel('继续对话')).toHaveCount(0);
      expect((await post(second.page,sh,`${base}/turns`,{messageId:`unsafe-${randomUUID()}`,text:'must not send',selection:{agentId:'fakeacp',model:'fake/m2'},disclosure:'only-this'})).status()).not.toBe(202);
      // The team administrator transfers stewardship. The new steward is not a
      // team admin, so a fresh outside invite additionally needs admin approval.
      await dialog.getByLabel('移交负责人账号 ID').fill(second.user.id);
      const transferReload=page.waitForResponse(r=>r.request().method()==='GET'&&new URL(r.url()).pathname===collab);
      const transferred=await confirmControl(page,dialog.getByRole('button',{name:'移交负责人'}),'确定移交此团队对话的负责人？',`${collab}/transfer`);
      expect(transferred.status()).toBe(200);
      expect(transferred.request().postDataJSON()).toEqual({accountId:second.user.id,version:shared.version});
      expect((await transferReload).status()).toBe(200);
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      const steward=await snapshot(second.page);
      expect(steward).toMatchObject({stewardId:second.user.id,canManage:true,canTransfer:false});
      await expect(row).toHaveCount(1);
      expect((await events(second.page)).events.filter(r=>r.event.kind==='prompt')).toEqual(sharedRows);
      await second.page.getByRole('button',{name:'邀请协作'}).click();
      const stewardDialog=second.page.getByRole('dialog');
      await expect(stewardDialog.getByText('管理协作')).toBeVisible();
      await expect(stewardDialog.getByLabel('移交负责人账号 ID')).toHaveCount(0);
      await expect(stewardDialog.getByRole('button',{name:'移交负责人'})).toHaveCount(0);
      expect((await post(second.page,sh,`${collab}/transfer`,{accountId:owner.id,version:steward.version})).status()).toBe(403);
      expect((await snapshot(page)).stewardId).toBe(second.user.id);
      await second.page.keyboard.press('Escape');
      await expect(stewardDialog).toHaveCount(0);
      const invited=await json<{id:string;status:string}>(await post(second.page,sh,`${collab}/invites`,{email:third.email,scope:'read',expiresAt:Date.now()+3600_000,version:steward.version,teamId:steward.teamId,projectId:project.id}));
      expect(invited.status).toBe('pending');
      expect((await third.page.request.get(base)).status()).not.toBe(200);
      await third.page.goto('/#/home');
      const thirdInbox=third.page.getByRole('region',{name:'协作邀请'});
      await expect(thirdInbox.getByRole('button',{name:'接受邀请'})).toBeVisible();
      await thirdInbox.getByRole('button',{name:'接受邀请'}).click();
      await expect(thirdInbox.getByText('已接受，等待管理员批准。')).toBeVisible();
      expect((await third.page.request.get(base)).status()).not.toBe(200);
      // Load a known pre-approval version. The next real approval invalidates
      // it; this does not rely on a panel surviving the first-enrollment switch.
      await page.getByRole('button',{name:'邀请协作',exact:true}).click();
      await dialog.getByLabel('移交负责人账号 ID').fill(second.user.id);
      await json(await post(page,oh,`/api/me/thread-collaboration/approvals/${invited.id}/approve`,{}));
      expect((await json<{threads:{threadId:string}[]}>(await third.page.request.get('/api/me/thread-collaboration/threads'))).threads).toContainEqual(expect.objectContaining({threadId:receipt.threadId}));
      await third.page.goto(`/#/threads/${receipt.threadId}`);
      await expect(third.page.getByRole('article').filter({hasText:text})).toHaveCount(1);
      const detailsUrl=`${base}/details`;
      const detailHeaders={'x-hub-expected-account':third.user.id};
      const details=await json<{subject:{kind:string;id:string};environment?:unknown;automationThreadId?:string}>(
        await third.page.request.get(`${detailsUrl}?include=tasks,limits,context,load`,{headers:detailHeaders}));
      expect(details.subject).toEqual({kind:'thread',id:receipt.threadId});
      const guestSchedules=await third.page.request.get(auto,{headers:detailHeaders});
      expect([200,403,404]).toContain(guestSchedules.status());
      if(guestSchedules.ok()) {
        const visible=await json<{automations:unknown[];capabilities:{create:boolean}}>(guestSchedules);
        expect(visible.automations).toEqual([]);
        expect(visible.capabilities.create).toBe(false);
      }
      if ((await third.page.request.get(`/api/sessions/${receipt.sessionId}/details`,{headers:detailHeaders})).status()!==200) {
        expect(Object.keys(details).sort()).toEqual(['automationThreadId','subject']);
      }
      await third.page.getByRole('button',{name:'对话详情',exact:true}).click();
      await expect(third.page.getByRole('heading',{name:'对话详情',exact:true})).toBeVisible();
      await expect(third.page.getByRole('button',{name:'关闭对话详情'})).toBeVisible();
      await expect(third.page.getByText(protectedName,{exact:true})).toHaveCount(0);
      expect((await events(third.page)).events.filter(r=>r.event.kind==='prompt')).toEqual(sharedRows);
      expect((await third.page.request.get(`/api/projects/${foreign.id}/canvas`)).status()).toBe(200);
      expect((await second.page.request.get(`/api/projects/${foreign.id}/canvas`)).status()).not.toBe(200);
      const beforeRevoke=await snapshot(page);
      // The owner's still-open panel predates the approval. Its
      // stale transfer must be rejected, then the panel reloads authoritative state.
      const staleReload=page.waitForResponse(r=>r.request().method()==='GET'&&new URL(r.url()).pathname===collab);
      const stale=await confirmControl(page,dialog.getByRole('button',{name:'移交负责人'}),'确定移交此团队对话的负责人？',`${collab}/transfer`);
      expect(stale.status()).toBe(409);
      expect(stale.request().postDataJSON().version).not.toBe(beforeRevoke.version);
      expect((await staleReload).status()).toBe(200);
      await expect(dialog.getByText('协作信息已变化，请重新确认。')).toBeVisible();
      const memberRow=dialog.getByText(third.user.id,{exact:false}).locator('..');
      await expect(memberRow).toBeVisible();
      const revokedResponse=await confirmControl(page,memberRow.getByRole('button',{name:'撤销资格'}),'确定撤销该成员的协作资格？',`${collab}/members/${third.user.id}/revoke`);
      expect(revokedResponse.status()).toBe(200);
      expect(revokedResponse.request().postDataJSON()).toEqual({version:beforeRevoke.version});
      expect((await snapshot(page)).members).not.toContainEqual({accountId:third.user.id,scope:'read'});
      const rawProject=await third.page.request.get(`/api/projects/${project.id}/canvas`);
      const rawSession=await third.page.request.get(`/api/sessions/${receipt.sessionId}`);
      const revoked=await third.page.request.get(`${base}/events?after=0`);
      expect((await third.page.request.get(detailsUrl,{headers:detailHeaders})).status()).toBe(404);
      if(rawProject.status()!==200 || rawSession.status()!==200) expect(revoked.status()).not.toBe(200);
      expect((await json<{threads:{threadId:string}[]}>(await third.page.request.get('/api/me/thread-collaboration/threads'))).threads.map(t=>t.threadId)).not.toContain(receipt.threadId);
      expect((await events(page)).events.filter(r=>r.event.kind==='prompt')).toEqual(sharedRows);
      await second.page.screenshot({path:test.info().outputPath(`team-thread-${width}.png`)});
    } finally {
      await second?.context.close(); await third?.context.close(); stopFakeWorker(); rmSync(root,{recursive:true,force:true});
    }
  });
});
