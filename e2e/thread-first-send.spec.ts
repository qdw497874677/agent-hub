import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, request, test, type APIRequestContext, type APIResponse } from '@playwright/test';
import { ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { expectThreadOffer } from './thread-worker-ready.ts';
import { loginByApi, TEST_EMAIL, testPassword } from './login.ts';

async function body<T>(r: APIResponse, status: number): Promise<T> {
  expect(r.status(), `${r.url()}: ${await r.text()}`).toBe(status);
  return r.json();
}
async function client(api: APIRequestContext, origin: string) {
  const csrf = (await api.storageState()).cookies.find(c => c.name === 'hub_csrf')!.value;
  const headers = { origin, 'x-hub-csrf': csrf };
  return {
    post: (url: string, data: object) => api.post(url, { data, headers }),
    put: (url: string, data: object) => api.put(url, { data, headers })
  };
}
type Receipt = {threadId: string; sessionId: string; deliveryId: string; turnId: string};

test('两台设备并发首发只建一个 Thread；真实结束之前下一条不会进入 Agent', async ({ page, baseURL }) => {
  test.setTimeout(90_000);
  const dir = mkdtempSync(join(tmpdir(), 'thread-first-send-'));
  const second = await request.newContext({ baseURL });
  try {
    await loginByApi(page);
    expect((await second.post('/api/auth/login', { data: { email: TEST_EMAIL, password: testPassword() } })).ok()).toBe(true);
    const a = await client(page.request, baseURL!), b = await client(second, baseURL!);
    const workerId = await ensureFakeWorker(page, baseURL!, 'opencode', {agentArgs:['--gate-dir',dir]});
    await expectThreadOffer(page.request,workerId,'opencode','fake/m2');
    const { id:projectId } = await body<{id:string}>(await a.post('/api/projects', { name:'Thread first-send',rootPath:dir,workerId }),201);
    const { id:workspaceId } = await body<{id:string}>(await a.post(`/api/projects/${projectId}/workspaces`,{workerId,kind:'long_lived',mode:'link',path:dir}),201);
    const draftId='from-two-devices';
    const draft={projectId,workspaceId,workerId,agentId:'opencode',model:'fake/m2',options:{},text:'please-hold:first',attachmentIds:[]};
    const route=`/api/me/thread-drafts/${draftId}`;
    const wrongAccount = {origin:baseURL!, 'x-hub-csrf':(await page.context().cookies()).find(c=>c.name==='hub_csrf')!.value, 'x-hub-expected-account':'not-the-draft-owner'};
    expect((await page.request.put(route,{headers:wrongAccount,data:{baseRevision:0,body:draft}})).status()).toBe(403);
    expect((await page.request.get(route)).status()).toBe(404);
    await body(await a.put(route,{baseRevision:0,body:draft}),200);
    const read=await body<{draft:{revision:number}}>(await second.get(route),200);
    const payload={...draft,revision:read.draft.revision,draftId};
    expect((await page.request.post('/api/threads/launch',{headers:wrongAccount,data:{...payload,commandId:'wrong-account'}})).status()).toBe(403);
    expect((await body<{receipt:null}>(await second.get(`${route}/launch`),200)).receipt).toBeNull();
    const [one,two]=await Promise.all([a.post('/api/threads/launch',{...payload,commandId:'device-1'}),b.post('/api/threads/launch',{...payload,commandId:'device-2'})]);
    const {receipt}=await body<{receipt:Receipt}>(one,202);
    expect((await body<{receipt:Receipt}>(two,202)).receipt).toEqual(receipt);
    expect((await body<{receipt:Receipt}>(await second.get(`${route}/launch`),200)).receipt).toEqual(receipt);
    expect((await b.post('/api/threads/launch',{...payload,commandId:'changed',text:'另一份未发送的改稿'})).status()).toBe(409);
    await expect.poll(()=>existsSync(join(dir,'hold-first.started')),{timeout:25_000}).toBe(true);
    const turns=`/api/threads/${receipt.threadId}/turns`, session=`/api/sessions/${receipt.sessionId}`;
    const next={messageId:'next',text:'please-mark:second'};
    const follow=await body<{receipt:Receipt}>(await b.post(turns,next),202);
    expect((await body<{receipt:Receipt}>(await a.post(turns,next),202)).receipt).toEqual(follow.receipt);
    expect((await a.post(turns,{...next,text:'changed'})).status()).toBe(409);
    expect((await a.post(`${session}/prompt`,{text:'不允许另起入口',attachments:[]})).status()).toBe(409);
    expect(await body<{id:string;state:string}[]>(await page.request.get(`${session}/deliveries`),200)).toEqual(expect.arrayContaining([
      expect.objectContaining({id:receipt.deliveryId,state:'sending'}),expect.objectContaining({id:follow.receipt.deliveryId,state:'queued'})
    ]));
    expect(existsSync(join(dir,'mark-second.started'))).toBe(false);
    writeFileSync(join(dir,'hold-first.go'),'go');
    type Entry={event:{kind:string;deliveryId?:string;outcome?:string;text?:string}};
    await expect.poll(async()=> (await body<Entry[]>(await second.get(`${session}/events`),200))
      .filter(e=>e.event.kind==='ended').map(e=>[e.event.deliveryId,e.event.outcome]),{timeout:25_000})
      .toEqual([[receipt.deliveryId,'done'],[follow.receipt.deliveryId,'done']]);
    const rows=await body<Entry[]>(await second.get(`${session}/events`),200);
    expect(rows.filter(e=>e.event.kind==='prompt').map(e=>e.event.text)).toEqual([draft.text,next.text]);
    for(const marker of ['hold-first.started','mark-second.started'])
      expect(readFileSync(join(dir,marker),'utf8').trim().split('\n')).toHaveLength(1);
    expect(follow.receipt.sessionId).toBe(receipt.sessionId);
    expect(follow.receipt.threadId).toBe(receipt.threadId);
  } finally {
    stopFakeWorker(); await second.dispose(); rmSync(dir,{force:true,recursive:true});
  }
});
