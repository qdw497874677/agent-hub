import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { test, expect, type APIResponse } from '@playwright/test';
import { ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';

async function json<T>(response: APIResponse, status = 200): Promise<T> {
  expect(response.status(), `${response.url()} ${await response.text()}`).toBe(status);
  return response.json();
}
type Receipt = {threadId:string; turnId:string; state?:string; bindingId?:string; deliveryId?:string; sessionId?:string};
type Row = {cursor:number; bindingId:string; sessionId:string; agentId:string; sourceSeq:number; event:{kind:string;text?:string;outcome?:string;delta?:string}};

for (const width of [390,1280]) test.describe(`真实 Thread 跨 Agent ${width}px`, () => {
test.use({ viewport: { width, height:844 }, isMobile: width===390, hasTouch: width===390 });
test('原回合结束前只排队；同一地址、工作目录、稳定游标，无重复派发', async ({page,baseURL}) => {
  test.skip(process.env.HUB_THREAD_MULTI_BINDING !== '1','requires explicit managed Thread enrollment');
  test.setTimeout(120_000);
  const root=mkdtempSync(join(tmpdir(),'thread-agent-pair-'));
  try {
    await loginByApi(page);
    const fake=resolve('packages/adapters/acp/test-fixtures/fake-agent.mjs');
    const agents=['first-acp','second-acp'].map(id=>{
      writeFileSync(join(root,`${id}.go`),'go');
      return {id,label:id,command:process.execPath,args:[fake,'--gate-dir',root,'--startup-gate',join(root,id),'--session-ref',`native-${id}`],listModelsArgs:[fake,'--models']};
    });
    const workerId=await ensureFakeWorker(page,baseURL!,agents[0]!.id,{env:{ACP_AGENTS:JSON.stringify(agents)}});
    const csrf=(await page.context().cookies()).find(c=>c.name==='hub_csrf')!.value;
    const headers={origin:baseURL!,'x-hub-csrf':csrf};
    const post=(url:string,data:object)=>page.request.post(url,{headers,data});
    const get=async<T>(url:string)=>json<T>(await page.request.get(url));
    // A connected Worker can still be discovering its models. Do not create
    // the Thread until both real adapter offers have arrived from this Worker.
    await expect.poll(async () => {
      const workers = await get<{workerId:string;agentModels?:{agentId:string;models:string[];readiness?:{state:string}}[]}[]>('/api/workers');
      const offers = workers.find(worker=>worker.workerId===workerId)?.agentModels ?? [];
      return agents.every(agent=>offers.some(offer=>offer.agentId===agent.id&&offer.readiness?.state==='ready'&&offer.models.includes('fake/m2')));
    },{timeout:30_000}).toBe(true);
    const project=await json<{id:string}>(await post('/api/projects',{name:'两段执行，一个话题',rootPath:root,workerId}),201);
    const ws=await json<{id:string}>(await post(`/api/projects/${project.id}/workspaces`,{workerId,kind:'long_lived',mode:'link',path:root}),201);
    const draft={projectId:project.id,workspaceId:ws.id,workerId,agentId:'first-acp',model:'fake/m2',options:{},text:'please-hold:alpha',attachmentIds:[]};
    const draftId=`pair-${width}`;
    await json(await page.request.put(`/api/me/thread-drafts/${draftId}`,{headers,data:{baseRevision:0,body:draft}}));
    const {receipt:a}=await json<{receipt:Receipt}>(await post('/api/threads/launch',{...draft,draftId,commandId:`first-post-${width}`,revision:1}),202);
    const url=`/api/threads/${a.threadId}`;
    await expect.poll(()=>existsSync(join(root,'hold-alpha.started')),{timeout:30_000}).toBe(true);
    expect((await get<{thread:{managed:boolean}}>(url)).thread.managed).toBe(true);
    const choices=(await get<{choices:{agentId:string;model:string;historyAvailable:boolean}[]}>(`${url}/choices`)).choices;
    expect(choices).toContainEqual(expect.objectContaining({agentId:'second-acp',model:'fake/m1',historyAvailable:false}));
    const nextText='please-mark:beta',selection={agentId:'second-acp',model:'fake/m1'};
    expect((await post(`${url}/turns`,{messageId:'no-history',text:nextText,selection,disclosure:'with-history'})).status()).toBe(409);
    await page.goto(`/#/threads/${a.threadId}`);
    const composer=page.getByRole('textbox',{name:'继续对话',exact:true});
    const picker=page.getByLabel('下一条发送给');
    const input=page.locator('[data-testid="managed-thread-chat"]');
    let turnPosts=0;
    page.on('request', req => { if(req.method()==='POST' && new URL(req.url()).pathname===`${url}/turns`) turnPosts++; });
    await picker.selectOption({ label:'second-acp · fake/m1' });
    await composer.fill(nextText);
    expect(turnPosts).toBe(0);
    const ack=page.waitForResponse(res=>res.request().method()==='POST' && new URL(res.url()).pathname===`${url}/turns`);
    await input.getByRole('button',{name:'发送',exact:true}).click();
    const admitted=await ack;
    expect(admitted.status()).toBe(202);
    const {receipt:b}=await admitted.json() as {receipt:Receipt};
    const next=admitted.request().postDataJSON() as {messageId:string;text:string;selection:typeof selection;disclosure:string};
    expect(next).toMatchObject({text:nextText,selection,disclosure:'only-this'});
    expect(next.messageId).toBeTruthy();
    expect(b).toMatchObject({state:'queued',threadId:a.threadId});
    expect(b.turnId).not.toBe(a.turnId);
    for(const key of ['sessionId','bindingId','deliveryId']) expect(b).not.toHaveProperty(key);
    expect((await json<{receipt:Receipt}>(await post(`${url}/turns`,next),202)).receipt).toEqual(b);
    expect((await post(`${url}/turns`,{...next,selection:{agentId:'first-acp',model:'fake/m2'}})).status()).toBe(409);
    expect(existsSync(join(root,'second-acp.started'))).toBe(false);
    await expect(composer).toBeEnabled();
    await composer.fill('第三句草稿，未发送');
    const before=await get<{events:Row[];nextCursor:number}>(`${url}/events?after=0`);
    expect(before.events.map(x=>x.agentId)).not.toContain('second-acp');
    writeFileSync(join(root,'hold-alpha.go'),'go');
    await expect.poll(()=>existsSync(join(root,'mark-beta.started')),{timeout:40_000}).toBe(true);
    const later=await get<{receipt:Receipt}>(`${url}/turns/receipts/${encodeURIComponent(next.messageId)}`);
    expect(later.receipt.turnId).toBe(b.turnId);
    expect(later.receipt.sessionId).not.toBe(a.sessionId);
    const target=await get<{agentId:string;workspaceId:string;taskId:string|null;agentSessionRef:string}>(`/api/sessions/${later.receipt.sessionId}`);
    expect(target).toMatchObject({agentId:'second-acp',workspaceId:ws.id,taskId:null,agentSessionRef:'native-second-acp'});
    await expect.poll(async()=>(await get<{events:Row[]}>(`${url}/events?after=0`)).events.filter(row=>row.event.kind==='ended').map(r=>[r.agentId,r.event.outcome])).toEqual([['first-acp','done'],['second-acp','done']]);
    const all=(await get<{events:Row[]}>(`${url}/events?after=0`)).events;
    expect(all.filter(r=>r.event.kind==='prompt').map(r=>[r.agentId,r.sourceSeq,r.event.text])).toEqual([['first-acp',1,draft.text],['second-acp',1,next.text]]);
    const after=(await get<{events:Row[]}>(`${url}/events?after=${before.nextCursor}`)).events;
    expect([...before.events,...after]).toEqual(all);
    expect(new Set(all.map(r=>r.cursor)).size).toBe(all.length);
    expect((await post(`/api/sessions/${a.sessionId}/prompt`,{text:'retired',attachments:[]})).status()).toBe(409);
    expect((await post(`/api/sessions/${later.receipt.sessionId}/prompt`,{text:'bypass',attachments:[]})).status()).toBe(409);
    expect((await get<{threads:{threadId:string}[]}>(`/api/projects/${project.id}/threads`)).threads.map(t=>t.threadId)).toEqual([a.threadId]);
    await page.reload();
    await expect(composer).toHaveValue('第三句草稿，未发送');
    await expect(page).toHaveURL(new RegExp(`#/threads/${a.threadId}$`));
    await expect(input.getByText(nextText,{exact:true})).toBeVisible();
    await expect(input.getByText(draft.text,{exact:true})).toBeVisible();
    await expect(input.getByText('消息已受理，运行结果见对话记录。',{exact:true})).not.toBeVisible();
    expect(turnPosts).toBe(1);
    await page.screenshot({path:test.info().outputPath(`two-real-agents-${width}.png`)});
    for(const name of ['first-acp.started','second-acp.started','mark-beta.started','hold-alpha.started'])
      expect(readFileSync(join(root,name),'utf8').trim().split('\n')).toHaveLength(1);
  } finally { stopFakeWorker(); rmSync(root,{recursive:true,force:true}); }
});
});
