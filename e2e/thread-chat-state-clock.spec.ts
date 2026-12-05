import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, test } from '@playwright/test';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';

test.afterAll(() => stopFakeWorker());
for (const width of [1280, 390]) {
  test(`runtime clock survives reload and a queued next turn ${width}`, async ({ page, baseURL }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: 844 });
    const dir = mkdtempSync(join(tmpdir(), 'thread-chat-clock-'));
    try {
      await loginByApi(page);
      const workerId = await ensureFakeWorker(page, baseURL!, FAKE_AGENT_ID, { agentArgs: ['--gate-dir', dir] });
      const csrf = (await page.context().cookies()).find(c => c.name === 'hub_csrf')!.value;
      const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
      const post = async (url: string, data: object) => { const r = await page.request.post(url, { data, headers }); expect(r.ok(), await r.text()).toBe(true); return r.json(); };
      const project = await post('/api/projects', { name: `Clock ${width}`, rootPath: dir, workerId }) as { id: string };
      const task = await post('/api/tasks', { projectId: project.id, title: 'Clock' }) as { id: string };
      const session = await post('/api/sessions/derive', { taskId: task.id, agentId: FAKE_AGENT_ID, model: '' }) as { id: string };
      await page.goto(`/#/p/${project.id}/focus/${session.id}`);
      const first = await post(`/api/sessions/${session.id}/prompt`, { text: `please-hold:clock${width}`, briefing: false }) as { deliveryId: string };
      await expect.poll(() => existsSync(join(dir, `hold-clock${width}.started`)), { timeout: 30_000 }).toBe(true);
      const start = async () => {
        const rows = await (await page.request.get(`/api/sessions/${session.id}/deliveries`)).json() as Array<{id:string; runtimeStartedAt?:number}>;
        return rows.find(row => row.id === first.deliveryId)?.runtimeStartedAt;
      };
      await expect.poll(start, { timeout: 30_000 }).toEqual(expect.any(Number));
      const initial = await start();
      const hint = page.getByTestId('turn-hint');
      await expect(hint).toContainText(/正在工作 · \d+ 秒/);
      await expect.poll(async () => Number((await hint.innerText()).match(/(\d+) 秒/)?.[1] ?? -1), { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
      await post(`/api/sessions/${session.id}/prompt`, { text: 'next waits for clock', briefing: false });
      await expect(page.getByTestId('queued-stack')).toContainText('排队中 1 条');
      await page.reload();
      await expect(hint).toContainText(/正在工作 · \d+ 秒/);
      expect(Number((await hint.innerText()).match(/(\d+) 秒/)?.[1])).toBeGreaterThanOrEqual(2);
      expect(await start()).toBe(initial);
    } finally {
      writeFileSync(join(dir, `hold-clock${width}.go`), '');
      stopFakeWorker();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
