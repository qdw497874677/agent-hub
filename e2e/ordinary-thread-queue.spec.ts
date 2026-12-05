import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type APIResponse } from '@playwright/test';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { expectThreadOffer } from './thread-worker-ready.ts';

async function read<T>(response: APIResponse): Promise<T> {
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}

for (const width of [1280, 390]) {
  test(`ordinary Thread keeps its blocked follow-up visible exactly once (${width}px)`, async ({ page, baseURL }) => {
    test.setTimeout(100_000);
    const dir = mkdtempSync(join(tmpdir(), 'ordinary-thread-queue-'));
    const gate = `ordinary-${width}`;
    try {
      await page.setViewportSize({ width, height: 844 });
      await loginByApi(page);
      const workerId = await ensureFakeWorker(page, baseURL!, FAKE_AGENT_ID, { agentArgs: ['--gate-dir', dir] });
      await expectThreadOffer(page.request, workerId, FAKE_AGENT_ID, 'fake/m2');
      const csrf = (await page.context().cookies()).find(c => c.name === 'hub_csrf')!.value;
      const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
      const post = async <T>(path: string, data: object) => read<T>(await page.request.post(path, { data, headers }));
      const project = await post<{id:string}>('/api/projects', {name: gate, rootPath: dir, workerId});
      const ws = await post<{id:string}>(`/api/projects/${project.id}/workspaces`, {kind:'long_lived', mode:'link', path:dir, workerId});
      const draft = { projectId: project.id, workspaceId: ws.id, workerId, agentId: FAKE_AGENT_ID, model:'fake/m2', options:{}, text:`please-hold:${gate}`, attachmentIds:[] };
      const saved = await read<{draft:{revision:number}}>(await page.request.put(`/api/me/thread-drafts/${gate}`, {headers, data:{baseRevision:0,body:draft}}));
      const {receipt} = await post<{receipt:{threadId:string;sessionId:string}}>('/api/threads/launch', { ...draft, draftId:gate, commandId:gate, revision:saved.draft.revision });
      await expect.poll(() => existsSync(join(dir, `hold-${gate}.started`)), {timeout:30_000}).toBe(true);
      const writes: string[] = [];
      page.on('request', req => {
        if (!['GET','HEAD','OPTIONS'].includes(req.method())) writes.push(new URL(req.url()).pathname);
      });
      await page.goto(`/#/threads/${receipt.threadId}`);
      await page.getByLabel('继续对话', {exact:true}).fill(`follow-up ${gate}`);
      const accepted = page.waitForResponse(r => r.request().method()==='POST' && new URL(r.url()).pathname===`/api/threads/${receipt.threadId}/turns`);
      await page.getByRole('button', {name:'发送', exact:true}).click();
      expect((await accepted).status()).toBe(202);
      const rows = async () => read<Array<{state:string;seq:number}>>(await page.request.get(`/api/sessions/${receipt.sessionId}/deliveries`));
      await expect.poll(async () => (await rows()).filter(r=>r.state==='queued').length).toBe(1);
      const stack = page.getByTestId('queued-stack');
      const log = page.getByRole('log', {name:'会话记录'});
      const bubble = page.getByTestId('msg-user').filter({hasText:`follow-up ${gate}`});
      const assertQueue = async () => {
        await expect(stack).toHaveCount(1);
        await expect(stack).toContainText('排队中 1 条');
        if (width===390) {
          await expect(log.getByTestId('queued-stack')).toHaveCount(0);
          await expect(page.getByTestId('composer-lane').getByTestId('queued-stack')).toBeVisible();
          const toggle=stack.getByRole('button',{name:/排队中 1 条/});
          if (await toggle.getAttribute('aria-expanded')==='false') await toggle.click();
        } else await expect(log.getByTestId('queued-stack')).toBeVisible();
        await expect(stack.getByText(`follow-up ${gate}`,{exact:true})).toBeVisible();
        await expect(bubble).toHaveCount(0);
        await expect(stack.getByRole('button')).toHaveCount(1); // expand only; never offer raw Session writes
      };
      await assertQueue();
      await page.reload();
      await assertQueue();
      expect(writes.filter(path=>path===`/api/threads/${receipt.threadId}/turns`)).toHaveLength(1);
      expect(writes.some(path=>path.startsWith(`/api/sessions/${receipt.sessionId}/`))).toBe(false);
      writeFileSync(join(dir,`hold-${gate}.go`),'');
      await expect.poll(async () => (await rows()).filter(r=>r.state==='delivered').length,{timeout:30_000}).toBe(2);
      await expect(bubble).toHaveCount(1);
      await expect(stack).toHaveCount(0);
    } finally {
      writeFileSync(join(dir,`hold-${gate}.go`),'');
      stopFakeWorker();
      rmSync(dir,{recursive:true,force:true});
    }
  });
}
