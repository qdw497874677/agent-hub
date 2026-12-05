import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, test } from '@playwright/test';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';

test.afterAll(() => stopFakeWorker());
for (const width of [1280, 390]) {
  test(`first transient receipt stays in timeline; blocked next is grouped ${width}`, async ({ page, baseURL }) => {
    await page.setViewportSize({ width, height: 844 });
    const dir = mkdtempSync(join(tmpdir(), 'thread-chat-queue-'));
    try {
      await loginByApi(page);
      const workerId = await ensureFakeWorker(page, baseURL!, FAKE_AGENT_ID, { agentArgs: ['--gate-dir', dir] });
      const csrf = (await page.context().cookies()).find(c => c.name === 'hub_csrf')!.value;
      const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
      const post = async (url: string, data: object) => { const r = await page.request.post(url, { data, headers }); expect(r.ok(), await r.text()).toBe(true); return r.json(); };
      const project = await post('/api/projects', { name: `Queue evidence ${width}`, rootPath: dir, workerId }) as { id: string };
      const task = await post('/api/tasks', { projectId: project.id, title: 'Queue evidence' }) as { id: string };
      const session = await post('/api/sessions/derive', { taskId: task.id, agentId: FAKE_AGENT_ID, model: '' }) as { id: string };
      let transient = true, transientSeen = false;
      await page.route(`**/api/sessions/${session.id}/deliveries`, async route => {
        const response = await route.fetch();
        const rows = await response.json() as Array<{state:string;attempt:number}>;
        if (transient && rows.length === 1) { rows[0]!.state = 'queued'; rows[0]!.attempt = 0; transientSeen = true; }
        await route.fulfill({ response, json: rows });
      });
      await page.route(`**/api/sessions/${session.id}/startup`, async route => { await route.fulfill({ json: { state: 'ready' } }); });
      await page.goto(`/#/p/${project.id}/focus/${session.id}`);
      await post(`/api/sessions/${session.id}/prompt`, { text: `please-hold:q${width}`, briefing: false });
      await expect.poll(() => transientSeen).toBe(true);
      const first = page.getByTestId('msg-user').filter({hasText:`please-hold:q${width}`});
      await expect(first).toBeVisible();
      await expect(page.getByTestId('queued-stack')).toHaveCount(0);
      transient = false;
      await expect.poll(() => existsSync(join(dir, `hold-q${width}.started`)), { timeout: 30_000 }).toBe(true);
      await post(`/api/sessions/${session.id}/prompt`, { text: 'next waits', briefing: false });
      const stack = page.getByTestId('queued-stack');
      await expect(stack).toBeVisible();
      await expect(stack).toContainText('排队中 1 条');
      await expect(page.getByTestId('msg-user').filter({hasText:'next waits'})).toHaveCount(0);
      const log = page.getByRole('log', { name: '会话记录' });
      if (width >= 600) await expect(log.getByTestId('queued-stack')).toBeVisible();
      else await expect(log.getByTestId('queued-stack')).toHaveCount(0);
    } finally { writeFileSync(join(dir, `hold-q${width}.go`), ''); stopFakeWorker(); rmSync(dir, { recursive: true, force: true }); }
  });
}
