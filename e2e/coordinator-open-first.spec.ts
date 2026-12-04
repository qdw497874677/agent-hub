import { expect, test } from '@playwright/test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loginByApi } from './login.ts';
import { ensureFakeWorker, stopFakeWorker, FAKE_AGENT_ID } from './fake-worker.ts';

for (const width of [390, 1280]) {
  test(`主控创建后不等待画布刷新，首句排队并只投递一次 (${width}px)`, async ({ page, baseURL }) => {
    await page.setViewportSize({ width, height: 844 });
    const root = mkdtempSync(join(tmpdir(), 'open-first-'));
    const gate = join(root, 'startup');
    let unlock!: () => void, hit!: () => void;
    const release = new Promise<void>((resolve) => { unlock = resolve; });
    const intercepted = new Promise<void>((resolve) => { hit = resolve; });
    try {
      await loginByApi(page);
      const workerId = await ensureFakeWorker(page, baseURL!, FAKE_AGENT_ID, { agentArgs: ['--startup-gate', gate, '--gate-dir', root] });
      const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')!.value;
      const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
      const post = async <T>(url: string, data: unknown): Promise<T> => {
        const response = await page.request.post(url, { data, headers });
        expect(response.ok(), await response.text()).toBe(true);
        return await response.json() as T;
      };
      const project = await post<{ id: string }>('/api/projects', { name: `open-first-${width}-${Date.now()}`, rootPath: root, workerId });
      await page.goto(`/#/p/${project.id}`);
      if (width < 1024) await page.getByRole('button', { name: '打开侧栏' }).click();
      const nav = width < 1024 ? page.getByTestId('nav-sheet') : page;
      await nav.getByRole('button', { name: '新建', exact: true }).click();
      await nav.getByTestId('sidebar-new-coordinator').click();
      const dialog = page.getByTestId('coordinator-dialog');
      await dialog.getByTestId('coordinator-agent').selectOption(FAKE_AGENT_ID);
      const machines = dialog.getByRole('radiogroup', { name: '在哪台跑' });
      if (await machines.isVisible()) {
        const workers = await (await page.request.get('/api/workers')).json() as Array<{ workerId: string; label: string }>;
        await machines.getByRole('radio', { name: workers.find((item) => item.workerId === workerId)!.label }).click();
      }
      await dialog.getByRole('radiogroup', { name: '选择工作目录' }).getByRole('radio').first().click();
      let submitted = false;
      page.on('request', (request) => { if (request.method() === 'POST' && request.url().endsWith('/api/coordinators')) submitted = true; });
      await page.route(`**/api/projects/${project.id}/canvas*`, async (route) => {
        if (submitted && route.request().method() === 'GET') { hit(); await release; }
        await route.continue();
      });
      const reply = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith('/api/coordinators'));
      await dialog.getByTestId('coordinator-start').click();
      const response = await reply;
      expect(response.status()).toBe(201);
      const { session: { id: sessionId } } = await response.json();
      await intercepted;
      await expect(dialog).toHaveCount(0);
      await expect(page).toHaveURL(new RegExp(`/focus/${sessionId}`));
      const box = page.getByLabel('发送消息', { exact: true });
      await expect(box).toBeEditable();
      await expect(page.getByTestId('session-startup-status')).toHaveCount(0);
      await expect(page.getByText('就绪', { exact: true })).toHaveCount(0);
      await box.fill('please-mark:first');
      const ack = page.waitForResponse((item) => item.request().method() === 'POST' && item.url().endsWith(`/${sessionId}/prompt`));
      await page.getByRole('button', { name: /^(发送|排队发送)$/ }).click();
      expect((await ack).status()).toBe(202);
      const delivered = async () => await (await page.request.get(`/api/sessions/${sessionId}/deliveries`)).json() as { state: string }[];
      await expect.poll(async () => (await delivered()).map((item) => item.state)).toEqual(['queued']);
      expect(existsSync(join(root, 'mark-first.started'))).toBe(false);
      unlock();
      writeFileSync(`${gate}.go`, 'test');
      await expect.poll(async () => (await delivered()).map((item) => item.state), { timeout: 20000 }).toEqual(['delivered']);
      expect(readFileSync(join(root, 'mark-first.started'), 'utf8').trim().split('\n')).toHaveLength(1);
    } finally {
      unlock();
      writeFileSync(`${gate}.go`, 'cleanup');
      stopFakeWorker();
      rmSync(root, { force: true, recursive: true });
    }
  });
}
