import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { loginByApi } from './login.ts';
import { ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';

test.afterAll(() => stopFakeWorker());

for (const mobile of [false, true]) {
  test.describe(mobile ? 'touch' : 'desktop', () => {
    if (mobile) test.use({ isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    for (const scenario of ['verified', 'offline', 'unknown'] as const) {
      test(`${scenario}: browsing preserves the reported value and makes no writes`, async ({ page, baseURL }) => {
        test.setTimeout(120_000);
        await page.setViewportSize({ width: mobile ? 390 : 1280, height: 844 });
        await loginByApi(page);
        const csrf = (await page.context().cookies()).find((c) => c.name === 'hub_csrf')?.value ?? '';
        const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
        const workerId = await ensureFakeWorker(page, baseURL!);
        const dir = mkdtempSync(join('/tmp/opencode', 'model-observation-'));
        try {
          const project = await (await page.request.post('/api/projects', { data: { name: `Observation ${scenario} ${mobile} ${Date.now()}`, rootPath: dir, workerId }, headers })).json() as { id: string };
          const task = await (await page.request.post('/api/tasks', { data: { projectId: project.id, title: 'Observation' }, headers })).json() as { id: string };
          const created = await page.request.post('/api/sessions/derive', { data: { taskId: task.id, agentId: 'fakeacp', model: '' }, headers });
          expect(created.ok(), await created.text()).toBeTruthy();
          const session = await created.json() as { id: string };
          const inject = (s: Record<string, unknown>) => ({ ...s, workerId, agentId: 'opencode', model: 'local/a', optionSpec: [{ id: 'model', label: '模型', category: 'model', kind: 'select', current: 'local/a', choices: ['local/a', 'local/b', 'hub-test/c'].map((value) => ({ kind: 'value', value: { value, label: value } })) }] });
          await page.route(`**/api/projects/${project.id}/canvas`, async (route) => {
            const result = await route.fetch();
            const body = await result.json();
            body.sessions = body.sessions.map((s: { id: string }) => s.id === session.id ? inject(s) : s);
            await route.fulfill({ response: result, json: body });
          });
          await page.route(new RegExp(`/api/sessions/${session.id}$`), async (route) => {
            const result = await route.fetch();
            await route.fulfill({ response: result, json: inject(await result.json()) });
          });
          let holdSwitch = false, holdStartup = false, trappedSwitch = 0, trappedStartup = 0;
          let releaseSwitch = () => {}, releaseStartup = () => {};
          const switchGate = new Promise<void>((resolve) => { releaseSwitch = resolve; });
          const startupGate = new Promise<void>((resolve) => { releaseStartup = resolve; });
          await page.route(`**/api/sessions/${session.id}/startup`, async (route) => {
            if (holdStartup) { trappedStartup++; await startupGate; }
            await route.fulfill({ json: { state: scenario === 'verified' ? 'ready' : scenario === 'offline' ? 'offline' : 'untracked' } }).catch(() => {});
          });
          await page.route(`**/api/sessions/${session.id}/model-switch`, async (route) => {
            if (holdSwitch) { trappedSwitch++; await switchGate; }
            await route.fulfill({ json: { state: scenario === 'verified' ? 'available' : 'unavailable', reason: scenario === 'offline' ? 'worker_offline' : 'runtime_unverified' } }).catch(() => {});
          });
          await page.route('**/api/workers', async (route) => {
            const result = await route.fetch();
            const workers = await result.json();
            if (scenario === 'offline') workers.find((w: { workerId: string }) => w.workerId === workerId).state = 'offline';
            await route.fulfill({ response: result, json: workers });
          });
          const writes: string[] = [];
          page.on('request', (request) => {
            if (request.method() !== 'GET' && /\/api\/sessions\//.test(new URL(request.url()).pathname)) writes.push(request.url());
          });
          await page.goto(`/#/p/${project.id}/focus/${session.id}`);
          const trigger = page.getByTestId('session-model-trigger');
          await expect(trigger).toContainText('a');
          if (mobile) await trigger.tap(); else await trigger.click();
          const picker = page.getByTestId('session-model-picker');
          await expect(picker).toBeVisible();
          const currentAgent = picker.locator('[data-current-agent]');
          await currentAgent.click();
          const row = picker.locator('[data-model-id="local/a"]');
          if (scenario === 'verified') {
            await expect(row).toHaveAttribute('data-current', 'true');
            await expect(row).toContainText('当前');
            holdStartup = true;
            await expect.poll(() => trappedStartup, { timeout: 10_000 }).toBeGreaterThan(0);
            await expect(row).toHaveAttribute('data-current', 'true');
            await expect(picker).toContainText('运行中');
            holdStartup = false; releaseStartup();
            await page.keyboard.press('Escape');
            holdSwitch = true;
            if (mobile) await trigger.tap(); else await trigger.click();
            await currentAgent.click();
            await expect.poll(() => trappedSwitch).toBeGreaterThan(0);
            const crossSource = picker.locator('[data-model-id="hub-test/c"]');
            await expect(crossSource).toBeDisabled();
            await expect(crossSource).toContainText('正在核对…');
            await expect(crossSource).not.toContainText('不可用');
            await expect(picker).toBeVisible();
            await expect(trigger).toHaveAttribute('aria-expanded', 'true');
            holdSwitch = false; releaseSwitch();
            await expect(crossSource).toBeEnabled();
            await expect(picker).toBeVisible();
            await expect(row).toHaveAttribute('data-current', 'true');
          } else {
            await expect(row).not.toHaveAttribute('data-current');
            await expect(row).toContainText('最近报告');
            await expect(trigger).toHaveAttribute('aria-label', /最近报告的模型，当前未确认/);
            await expect(picker.locator('[data-current-agent]')).toHaveCount(1);
            await expect(picker.locator('[data-current-agent]')).toHaveAttribute('aria-label', /会话 Agent/);
          }
          await picker.getByRole('combobox').fill('local');
          await page.keyboard.press('Escape');
          expect(writes).toEqual([]);
        } finally { rmSync(dir, { recursive: true, force: true }); }
      });
    }
  });
}
