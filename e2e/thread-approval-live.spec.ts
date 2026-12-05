import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test, type APIResponse } from '@playwright/test';
import { ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { loginByApi, openRegistration, verifyByApi } from './login.ts';

type Action = { bindingId:string; approvalId:string; turnId:string; deliveryId:string; sourceSeq:number };
type Row = { cursor:number; agentId:string; event:{kind:string;phase?:string;decision?:string;outcome?:string;text?:string}; action?:Action };
type Receipt = {threadId:string;turnId:string;bindingId:string;deliveryId:string;sessionId:string};

async function json<T>(response:APIResponse, status=200):Promise<T> {
  expect(response.status(), `${response.url()} ${await response.text()}`).toBe(status);
  return response.json();
}

for (const width of [390, 1280]) test.describe(`真实 Worker Codex 审批 ${width}px`, () => {
  test.use({viewport:{width,height:844},isMobile:width===390,hasTouch:width===390});
  test('原回合真实审批与选择下一 Agent 相互独立，拒绝后不重放', async ({page,request,baseURL}) => {
    test.skip(process.env.HUB_THREAD_MULTI_BINDING !== '1', 'requires explicit managed Thread enrollment');
    test.setTimeout(120_000);
    const root=mkdtempSync(join(tmpdir(),'thread-live-approval-'));
    try {
      await loginByApi(page);
      // This executable is test-only: it implements --version for readiness and
      // runs the real Codex adapter against the repository's JSON-RPC fixture.
      const shim=join(root,'codex-fixture');
      const fixture=resolve('packages/adapters/codex/test-fixtures/fake-app-server.mjs');
      writeFileSync(shim, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 'codex-cli fixture'; exit 0; fi\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fixture)} "$@"\n`, {mode:0o700});
      const workerId=await ensureFakeWorker(page,baseURL!,'other-acp',{env:{CODEX_COMMAND:shim,OPENAI_API_KEY:'fixture-only'}});
      const csrf=(await page.context().cookies()).find(c=>c.name==='hub_csrf')!.value;
      const headers={origin:baseURL!,'x-hub-csrf':csrf};
      const post=(url:string,data:object)=>page.request.post(url,{headers,data});
      const get=async<T>(url:string)=>json<T>(await page.request.get(url));
      const model='gpt-5.1-codex';
      await expect.poll(async()=>{
        const workers=await get<{workerId:string;agentModels?:{agentId:string;models:string[];readiness?:{state:string}}[]}[]>('/api/workers');
        const offers=workers.find(w=>w.workerId===workerId)?.agentModels ?? [];
        return offers.some(o=>o.agentId==='codex' && o.readiness?.state==='ready' && o.models.includes(model)) &&
          offers.some(o=>o.agentId==='other-acp' && o.readiness?.state==='ready' && o.models.includes('fake/m1'));
      },{timeout:30_000}).toBe(true);
      const project=await json<{id:string}>(await post('/api/projects',{name:`live-approval-${width}`,rootPath:root,workerId}),201);
      const workspace=await json<{id:string}>(await post(`/api/projects/${project.id}/workspaces`,{workerId,kind:'long_lived',mode:'link',path:root}),201);
      const draft={projectId:project.id,workspaceId:workspace.id,workerId,agentId:'codex',model,options:{},text:'approval-proof:exact',attachmentIds:[]};
      const draftId=`live-approval-${width}`;
      await json(await page.request.put(`/api/me/thread-drafts/${draftId}`,{headers,data:{baseRevision:0,body:draft}}));
      const {receipt}=await json<{receipt:Receipt}>(await post('/api/threads/launch',{...draft,draftId,commandId:`launch-approval-${width}`,revision:1}),202);
      const base=`/api/threads/${receipt.threadId}`;
      const events=async()=>(await get<{events:Row[]}>(`${base}/events?after=0`)).events;
      // GET only while waiting: no action is fabricated or introduced by a route mock.
      let approval:Row | undefined;
      await expect.poll(async()=>{
        approval=(await events()).find(row=>row.event.kind==='approval' && row.event.phase==='request' && !!row.action);
        return !!approval;
      },{timeout:40_000}).toBe(true);
      const action=approval!.action!;
      expect(approval!.agentId).toBe('codex');
      expect(action).toMatchObject({bindingId:receipt.bindingId,turnId:receipt.turnId,deliveryId:receipt.deliveryId});
      expect(action.approvalId).toBeTruthy();
      expect(action.sourceSeq).toBeGreaterThan(0);
      await page.goto(`/#/threads/${receipt.threadId}`);
      const picker=page.getByLabel('下一条发送给');
      await picker.selectOption({label:'假 ACP · fake/m1'});
      await expect(picker).toHaveValue(JSON.stringify(['other-acp','fake/m1']));
      const approvalUrl=`${base}/bindings/${encodeURIComponent(action.bindingId)}/approvals/${encodeURIComponent(action.approvalId)}`;
      const body={decision:'deny',sourceSeq:action.sourceSeq,turnId:action.turnId,deliveryId:action.deliveryId};
      if (width===390) {
        // Enroll the Thread while its original native request is actually live.
        // The second account can read, but cannot adopt that action; the owner
        // must still be able to respond with no configured future team runtime.
        await openRegistration(baseURL);
        const email=`approval-${crypto.randomUUID()}@example.test`,password='fixture password 123';
        expect((await request.post('/api/auth/register',{data:{email,password}})).ok()).toBe(true);
        await verifyByApi(request,email);
        expect((await request.post('/api/auth/login',{data:{email,password}})).ok()).toBe(true);
        const gh={origin:baseURL!,'x-hub-csrf':(await request.storageState()).cookies.find(c=>c.name==='hub_csrf')!.value};
        const metadata=await get<{teamId:string}>(`${base}/collaboration`);
        const invite=await json<{id:string}>(await post(`${base}/collaboration/invites`,{email,scope:'write',expiresAt:Date.now()+60000,version:null,teamId:metadata.teamId,projectId:project.id}));
        await json(await request.post(`/api/me/thread-collaboration/invites/${invite.id}/accept`,{headers:gh}));
        expect((await get<{thread:{canSend:boolean}}>(base)).thread.canSend).toBe(false);
        const guestRows=await json<{events:Row[]}>(await request.get(`${base}/events`));
        expect(guestRows.events.find(e=>e.cursor===approval!.cursor)?.action).toBeUndefined();
        expect((await request.post(approvalUrl,{headers:gh,data:body})).ok()).toBe(false);
        await page.reload();
        await expect(page.getByText('此对话为只读。')).toBeVisible();
      }
      // A different selected recipient cannot transfer authority, and forged
      // turn/binding identifiers cannot consume the pending original request.
      expect((await post(approvalUrl,{...body,turnId:'wrong-turn'})).status()).toBe(409);
      expect((await post(`${base}/bindings/wrong-binding/approvals/${encodeURIComponent(action.approvalId)}`,body)).status()).toBe(403);
      const still=(await events()).find(row=>row.cursor===approval!.cursor);
      expect(still?.action).toEqual(action);
      const article=page.getByRole('article').filter({has:page.getByRole('button',{name:'拒绝',exact:true})});
      await expect(article).toHaveCount(1);
      await expect(article.getByText(/审批记录.*Codex/i)).toBeVisible();
      const writes:string[]=[];
      page.on('request', req=>{if(req.method()==='POST' && new URL(req.url()).pathname.startsWith(base+'/')) writes.push(new URL(req.url()).pathname);});
      const responsePromise=page.waitForResponse(res=>res.request().method()==='POST' && new URL(res.url()).pathname===approvalUrl);
      await article.getByRole('button',{name:'拒绝',exact:true}).click();
      const response=await responsePromise;
      expect(response.status()).toBe(202);
      expect(response.request().postDataJSON()).toEqual(body);
      await expect.poll(async()=>{
        const rows=await events();
        return rows.some(row=>row.agentId==='codex' && row.event.kind==='approval' && row.event.phase==='resolved' && row.event.decision==='deny') &&
          rows.some(row=>row.agentId==='codex' && row.event.kind==='ended' && row.event.outcome==='done');
      },{timeout:30_000}).toBe(true);
      const final=await events();
      expect(final.filter(row=>row.event.kind==='approval' && row.event.phase==='request')).toHaveLength(1);
      expect(final.filter(row=>row.event.kind==='approval' && row.event.phase==='resolved')).toHaveLength(1);
      expect(final.filter(row=>row.event.kind==='prompt').map(row=>[row.agentId,row.event.text])).toEqual([['codex',draft.text]]);
      expect(final.filter(row=>row.agentId==='other-acp')).toHaveLength(0);
      expect(final.find(row=>row.cursor===approval!.cursor)?.action).toBeUndefined();
      await page.reload();
      await expect(page.getByRole('button',{name:'拒绝',exact:true})).toHaveCount(0);
      expect((await events()).filter(row=>row.event.kind==='approval' && row.event.phase==='resolved')).toHaveLength(1);
      expect(writes).toEqual([approvalUrl]);
      await page.screenshot({path:test.info().outputPath(`live-codex-approval-${width}.png`)});
    } finally { stopFakeWorker(); rmSync(root,{recursive:true,force:true}); }
  });
});
