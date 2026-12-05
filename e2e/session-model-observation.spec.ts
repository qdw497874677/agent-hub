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
      test(`${scenario}: observation stays distinct from draft selection without writes`, async ({ page, baseURL }) => {
        test.setTimeout(120_000);
        await page.setViewportSize({ width: mobile ? 390 : 1280, height: 844 });
        await loginByApi(page);
        const csrf = (await page.context().cookies()).find((c) => c.name === 'hub_csrf')?.value ?? '';
        const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
        const workerId = await ensureFakeWorker(page, baseURL!);
        const dir = mkdtempSync(join('/tmp/opencode', 'model-observation-'));
        let releaseStartup = () => {};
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
          let holdStartup = false, trappedStartup = 0;
          const startupGate = new Promise<void>((resolve) => { releaseStartup = resolve; });
          await page.route(`**/api/sessions/${session.id}/startup`, async (route) => {
            if (holdStartup) { trappedStartup++; await startupGate; }
            await route.fulfill({ json: { state: scenario === 'verified' ? 'ready' : scenario === 'offline' ? 'offline' : 'untracked' } }).catch(() => {});
          });
          await page.route(`**/api/sessions/${session.id}/model-switch`, async (route) => {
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
            if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method()) && new URL(request.url()).pathname.startsWith('/api/')) writes.push(request.url());
          });
          await page.goto(`/#/p/${project.id}/focus/${session.id}`);
          const trigger = page.getByTestId('session-model-trigger');
          await expect(trigger).toContainText('a');
          await expect(trigger).not.toContainText('上次');
          await expect(trigger).toHaveAccessibleName(/local\/a/);
          if (mobile) await trigger.tap(); else await trigger.click();
          const picker = page.getByTestId('session-model-picker');
          await expect(picker).toBeVisible();
          await expect(picker.getByTestId('session-model-sources')).toContainText(scenario === 'verified' ? '运行时报告：local/a' : '最近报告，当前未确认：local/a');
          const currentAgent = picker.locator('[data-current-agent]');
          await currentAgent.click();
          const row = picker.locator('[data-model-id="local/a"]');
          const crossSource = picker.locator('[data-model-id="hub-test/c"]');
          const fallback = picker.locator('[data-model-id=""]');
          const observation = picker.getByTestId('session-model-current');
          await expect(row).toBeVisible();
          await expect(row).not.toHaveAttribute('data-current');
          await expect(fallback).toContainText('已选');
          await expect(fallback).not.toHaveAttribute('data-current');
          await expect(crossSource).toBeEnabled();
          await expect(crossSource).not.toContainText('新建会话');
          await expect(currentAgent).toHaveAttribute('aria-label', /会话 Agent/);
          if (scenario === 'verified') {
            await expect(observation).toContainText('当前模型：local/a');
            await expect(picker).toContainText('运行中');
            await expect(currentAgent.locator('span.bg-success')).toHaveCount(1);
          } else {
            await expect(observation).toContainText('最近报告的模型，当前未确认：local/a');
            await expect(picker).not.toContainText('运行中');
            await expect(currentAgent.locator('span.bg-success')).toHaveCount(0);
          }
          // Select a real draft and reopen; neither action needs an eligibility
          // read, and the cross-source choice never enters the old disabled state.
          if (mobile) await crossSource.tap(); else await crossSource.click();
          await expect(trigger).toContainText('c');
          await expect(trigger).toHaveAccessibleName(/已选模型（随消息发送）.*hub-test\/c/);
          await expect(page.getByTestId('model-switch-confirm')).toHaveCount(0);
          await expect(page.getByTestId('model-switch-resume')).toHaveCount(0);
          if (mobile) await trigger.tap(); else await trigger.click();
          await expect(picker).toBeVisible();
          await expect(picker.getByTestId('session-model-sources')).toContainText('本次选择：hub-test/c');
          await currentAgent.click();
          await expect(crossSource).toBeEnabled();
          await expect(crossSource).toContainText('已选');
          await expect(crossSource).not.toContainText('正在核对');
          await expect(crossSource).not.toHaveAttribute('data-current');
          if (scenario === 'verified') await expect(observation).toContainText('当前模型：local/a');
          else await expect(observation).toContainText('最近报告的模型，当前未确认：local/a');
          // Startup refresh is real picker behavior (5s interval), unlike the
          // old assumption that reopening forces an eligibility GET.
          holdStartup = true;
          await expect.poll(() => trappedStartup, { timeout: 12_000 }).toBeGreaterThan(0);
          await expect(trigger).toContainText('c');
          await expect(crossSource).toContainText('已选');
          await expect(crossSource).not.toHaveAttribute('data-current');
          await expect(row).not.toHaveAttribute('data-current');
          await expect(crossSource).toBeEnabled();
          if (scenario === 'verified') {
            await expect(observation).toContainText('当前模型：local/a');
            await expect(currentAgent.locator('span.bg-success')).toHaveCount(1);
          } else {
            await expect(observation).toContainText('最近报告的模型，当前未确认：local/a');
            await expect(currentAgent.locator('span.bg-success')).toHaveCount(0);
          }
          holdStartup = false; releaseStartup();
          await page.keyboard.press('Escape');
          await expect(picker).toBeHidden();
          if (mobile) await trigger.tap(); else await trigger.click();
          await expect(picker).toBeVisible();
          await currentAgent.click();
          await expect(crossSource).toBeEnabled();
          await expect(crossSource).not.toContainText('正在核对');
          await expect(crossSource).toContainText('已选');
          await expect(crossSource).not.toHaveAttribute('data-current');
          await expect(row).not.toHaveAttribute('data-current');
          await picker.getByRole('combobox').fill('local');
          await page.keyboard.press('Escape');
          expect(writes).toEqual([]);
        } finally { releaseStartup(); rmSync(dir, { recursive: true, force: true }); }
      });
    }
  });
}
