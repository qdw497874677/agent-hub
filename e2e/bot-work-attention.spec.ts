import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type APIResponse } from '@playwright/test';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';

async function json<T>(response: Promise<APIResponse>, status: number): Promise<T> {
  const r = await response;
  expect(r.status(), `${r.url()} ${await r.text()}`).toBe(status);
  return r.json();
}

for (const width of [390, 1280]) {
  test(`成员目录只提示真的派生请求，回到原会话拒绝后收起（${width}px）`, async ({ page, baseURL }, info) => {
    await page.setViewportSize({ width, height: 844 });
    await loginByApi(page);
    const root = mkdtempSync(join(tmpdir(), 'bot-attention-'));
    try {
      const workerId = await ensureFakeWorker(page, baseURL!, FAKE_AGENT_ID, { agentArgs: ['--gate-dir', root] });
      const headers = { origin: baseURL!, 'x-hub-csrf': (await page.context().cookies()).find(c => c.name === 'hub_csrf')!.value };
      const post = (path: string, data: object) => page.request.post(path, { headers, data });
      const get = <T>(path: string) => json<T>(page.request.get(path), 200);
      const tag = Date.now().toString(36);
      const project = (await json<{ id: string }>(post('/api/projects', { name: `审批归属 ${tag}`, rootPath: root, workerId }), 201)).id;
      // Both projects exist before the browser caches its project directory.
      const other = await json<{id:string}>(post('/api/projects', { name: `不同项目 ${tag}` }), 201);
      const source = `source${tag}`;
      const target = `review${tag}`;
      const createBot = (name: string) => json<{ id: string }>(post(`/api/projects/${project}/agents`, { name, agentId: FAKE_AGENT_ID }), 201);
      const sender = await createBot(source);
      await createBot(target);
      const member = `/api/projects/${project}/bots/${sender.id}`;
      const { sessionId, deliveryId } = await json<{ sessionId: string; deliveryId: string }>(post(`${member}/conversation/messages`, {
        requestId: 'one', text: 'please-mark:attention'
      }), 202);
      const api = `/api/sessions/${sessionId}`;
      expect(await get<{botContainer?: unknown}>(api)).toMatchObject({
        id: sessionId, taskId: null, botContainer: {projectId: project, botId: sender.id, direct: true}
      });
      const terminal = async () => (await get<{ event: { kind: string; outcome?: string; deliveryId?: string } }[]>(`${api}/events`))
        .filter(({ event }) => event.kind === 'ended').map(({ event }) => [event.deliveryId, event.outcome]);
      await expect.poll(terminal).toEqual([[deliveryId, 'done']]);
      // A notification avoids an automatic reply to the source on denial. The
      // original human→Bot delivery's terminal receipt must remain unchanged.
      const request = await json<{ messageId: string; status: string }>(post(`${api}/messages`, {
        kind: 'send', to: `role:${target}`, body: '请确认本项目的校对请求'
      }), 201);
      expect(request.status).toBe('awaiting_approval');
      const summary = () => get<{ items: { botId: string; sessionId: string; pending: string[] }[] }>(`/api/projects/${project}/bot-work-summary`);
      expect((await summary()).items).toContainEqual(expect.objectContaining({ botId: sender.id, sessionId, pending: ['spawn'] }));
      const decisions: string[] = [];
      page.on('request', r => {
        if (r.method() === 'POST' && new URL(r.url()).pathname.endsWith('/decision')) decisions.push(new URL(r.url()).pathname);
      });
      const directory = `/#/bots/${project}`;
      const row = page.locator(`[data-testid="bot-item"][data-name="${source}"]`);
      await page.goto(directory);
      await expect(row.getByTestId('bot-summary-pending')).toBeVisible();
      await expect(page.locator(`[data-testid="bot-item"][data-name="${target}"]`).getByTestId('bot-summary-pending')).toHaveCount(0);
      await page.screenshot({ path: info.outputPath(`directory-pending-${width}.png`) });
      await row.getByRole('link').click();
      await expect(page.getByRole('link', { name: '工作记录', exact: true })).toHaveAttribute('aria-current', 'page');
      const card = page.getByTestId('spawn-approval').filter({ hasText: `role:${target}` });
      await page.getByTestId('bot-work-pending-spawn').click();
      await expect(card).toBeVisible();
      expect(page.url()).toContain(sessionId);
      await page.reload();
      await expect(card).toBeVisible();
      expect(decisions).toEqual([]);
      await card.getByTestId('spawn-reject').click();
      await expect(card).toHaveCount(0);
      expect(decisions).toEqual([`/api/messages/${request.messageId}/decision`]);
      const trace = await get<{ audit: { action: string }[] }>(`/api/messages/${request.messageId}/trace`);
      expect(trace.audit.filter(e => e.action === 'spawn_rejected')).toHaveLength(1);
      expect(trace.audit.some(e => e.action === 'spawned')).toBe(false);
      await page.goto(directory);
      await expect(row).toBeVisible();
      await expect.poll(async () => (await summary()).items.find(item => item.botId === sender.id)?.pending).toEqual([]);
      await expect(row.getByTestId('bot-summary-pending')).toHaveCount(0);
      await expect(row.getByRole('link')).toHaveAttribute('href', `#/bots/${project}/member/${sender.id}`);
      // Ordinary focus links can read this taskless session without inventing
      // an ordinary-prompt ingress. A different project URL must not adopt it.
      await page.goto(`/#/p/${project}/focus/${sessionId}/timeline`);
      await expect(page.getByRole('link', { name: /回到成员交办/ })).toHaveAttribute('href', `#/bots/${project}/member/${sender.id}`);
      await page.goto(`/#/p/${other.id}/focus/${sessionId}/messages`);
      await expect(page.getByTestId('session-route-state')).toContainText('找不到这条会话');
      await expect(page.getByTestId('session-messages')).toHaveCount(0);
      expect(await terminal()).toEqual([[deliveryId, 'done']]);
    } finally {
      stopFakeWorker();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
