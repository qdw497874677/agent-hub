import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type APIResponse } from '@playwright/test';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';

type Receipt = { sessionId: string; requestId: string; seq: number; turn: number; deliveryId: string; state: 'queued' };
async function json<T>(request: Promise<APIResponse>, status = 200): Promise<T> {
  const response = await request;
  expect(response.status(), `${response.url()}: ${await response.text()}`).toBe(status);
  return response.json();
}

test('我与 Bot 的项目会话：只读打开，首发一次，原会话续发，到达和结束均可核对', async ({ page, baseURL }) => {
  await loginByApi(page);
  const root = mkdtempSync(join(tmpdir(), 'bot-direct-'));
  const count = (key: string) => {
    const file = join(root, `mark-${key}.started`);
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').length : 0;
  };
  try {
    const workerId = await ensureFakeWorker(page, baseURL!, FAKE_AGENT_ID, { agentArgs: ['--gate-dir', root] });
    const headers = { origin: baseURL!, 'x-hub-csrf': (await page.context().cookies()).find(c => c.name === 'hub_csrf')!.value };
    const post = (path: string, data: object) => page.request.post(path, { data, headers });
    const p = await json<{id:string}>(post('/api/projects', { name:'与 Bot 的项目会话', rootPath:root, workerId }), 201);
    const bot = await json<{id:string}>(post(`/api/projects/${p.id}/agents`, { name:`bot${Date.now().toString(36)}`, agentId:FAKE_AGENT_ID }), 201);
    const api = `/api/projects/${p.id}/bots/${bot.id}/conversation`;
    const get = (path:string) => page.request.get(path);
    expect(await json(get(`${api}?requestId=one`))).toEqual({sessionId:null,canSend:true,placement:{workspaceId:expect.any(String),workerId},receipt:null});
    expect(count('one')).toBe(0);
    const send = (key:string) => json<Receipt>(post(`${api}/messages`,{requestId:key,text:`please-mark:${key}`}),202);
    const [one, duplicate] = await Promise.all([send('one'),send('one')]);
    expect(duplicate).toEqual(one);
    expect(one).toMatchObject({seq:1,turn:1,state:'queued',requestId:'one',deliveryId:expect.any(String)});
    const sid = `/api/sessions/${one.sessionId}`;
    expect(await json(get(sid))).toMatchObject({id:one.sessionId,taskId:null,agentId:FAKE_AGENT_ID,workerId});
    const ended = async () => {
      const events = await json<{seq:number;event:{kind:string;deliveryId?:string;outcome?:string;text?:string}}[]>(get(`${sid}/events`));
      return events.filter(e=>e.event.kind==='ended').map(e=>[e.event.deliveryId,e.event.outcome]);
    };
    await expect.poll(ended).toEqual([[one.deliveryId,'done']]);
    expect(await json(get(`${api}?requestId=one`))).toMatchObject({sessionId:one.sessionId,receipt:one});
    expect((await post(`${api}/messages`,{requestId:'one',text:'changed'})).status()).toBe(409);
    expect(await send('one')).toEqual(one);
    const two = await send('two');
    expect(two).toMatchObject({sessionId:one.sessionId,turn:2,state:'queued'});
    await expect.poll(ended).toEqual([[one.deliveryId,'done'],[two.deliveryId,'done']]);
    const deliveries = await json<{id:string;seq:number;state:string;attempt:number}[]>(get(`${sid}/deliveries`));
    expect(deliveries.map(d=>[d.id,d.seq,d.state,d.attempt])).toEqual([one,two].map(r=>[r.deliveryId,r.seq,'delivered',1]));
    const journal = await json<{seq:number;event:{kind:string;text?:string;clientMessageId?:string}}[]>(get(`${sid}/events`));
    expect(journal.filter(e=>e.event.kind==='prompt').map(e=>[e.seq,e.event.clientMessageId,e.event.text])).toEqual([one,two].map(r=>[r.seq,r.requestId,`please-mark:${r.requestId}`]));
    expect([count('one'),count('two')]).toEqual([1,1]);
    expect((await post(`${sid}/prompt`,{text:'please-mark:bypass'})).status()).toBe(403);
    expect(count('bypass')).toBe(0);
    // Revocation removes the current ingress, not project-authorized session history.
    const revoke = await page.request.delete(`/api/bots/${bot.id}/grants/${p.id}`,{headers});
    expect(revoke.ok(), await revoke.text()).toBeTruthy();
    expect((await get(`${api}?requestId=one`)).status()).toBe(404);
    expect((await post(`${sid}/prompt`,{text:'please-mark:bypass'})).status()).toBe(403);
    expect(await ended()).toEqual([[one.deliveryId,'done'],[two.deliveryId,'done']]);
    expect(count('bypass')).toBe(0);
    console.log(`bot direct: session=${one.sessionId}, deliveries=${one.deliveryId}/${two.deliveryId}, seq=${one.seq}/${two.seq}, ended=done/done, ACP=1/1`);
  } finally {
    stopFakeWorker();
    rmSync(root,{recursive:true,force:true});
  }
});
