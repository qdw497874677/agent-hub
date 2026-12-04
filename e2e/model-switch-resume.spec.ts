import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, expect } from '@playwright/test';
import { loginByApi } from './login.ts';
import { ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { expectDraft } from './composer-draft.ts';

test.afterAll(() => stopFakeWorker());

for (const mobile of [false, true]) {
  test.describe(mobile ? '触控' : '键盘', () => {
    if (mobile) test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } });
    test('同一 OpenCode 会话切换模型、核对与恢复', async ({ page, baseURL }) => {
      await loginByApi(page);
      const csrf = (await page.context().cookies()).find((c) => c.name === 'hub_csrf')?.value ?? '';
      const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
      const workerId = await ensureFakeWorker(page, baseURL!);
      const dir = mkdtempSync(join(tmpdir(), 'model-switch-'));
      try {
        const project = await (await page.request.post('/api/projects', { data: { name: `切换模型 ${Date.now()}`, rootPath: dir, workerId }, headers })).json() as { id: string };
        const task = await (await page.request.post('/api/tasks', { data: { projectId: project.id, title: '切换' }, headers })).json() as { id: string };
        const created = await page.request.post('/api/sessions/derive', { data: { taskId: task.id, agentId: 'fakeacp', model: '' }, headers });
        expect(created.ok(), await created.text()).toBeTruthy();
        const session = await created.json() as { id: string };
        let current = 'hub-demo/original';
        let serverState: 'available' | 'unknown' | 'restarting' = 'available';
        const target = 'my-codex/native-model';
        let pendingModel = target;
        let reads = 0;
        const writes: unknown[] = [];
        const prompts: Array<Record<string, unknown>> = [];
        const apiWrites: string[] = [];
        page.on('request', (request) => {
          const path = new URL(request.url()).pathname;
          if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method()) && path.startsWith('/api/')) apiWrites.push(path);
        });
        // D3 injects only the selected Hub provider, not all providers into the runtime.
        const spec = () => [{ id: 'model', label: '模型', category: 'model', kind: 'select', current, choices: ['my-codex/native-model', ...(current.startsWith('hub-') ? [current] : [])].map((value) => ({ kind: 'value', value: { value, label: value } })) }];
        const inject = (s: Record<string, unknown>) => ({ ...s, agentId: 'opencode', model: current, optionSpec: spec() });
        // The mocked session claims OpenCode on this worker; its catalog offer must
        // explicitly advertise the Hub protocol instead of relying on unknown support.
        await page.route('**/api/workers', async (route) => {
          const response = await route.fetch();
          const workers = await response.json();
          const worker = workers.find((candidate: { workerId: string }) => candidate.workerId === workerId);
          expect(worker).toBeTruthy();
          worker.agentModels = [...(worker.agentModels ?? []).filter((entry: { agentId: string }) => entry.agentId !== 'opencode'), { agentId: 'opencode', models: ['my-codex/native-model'], providers: ['openai-chat'], readiness: { state: 'ready' } }];
          await route.fulfill({ response, json: workers });
        });
        await page.route('**/api/providers/models?*', async (route) => {
          const url = new URL(route.request().url());
          if (url.searchParams.get('projectId') !== project.id) { await route.continue(); return; }
          await route.fulfill({ json: { providers: [
            { slug: 'demo', name: 'Demo', protocol: 'openai-chat', models: [{ id: 'hub-demo/original', label: 'original' }] },
            { slug: 'other', name: 'Other', protocol: 'openai-chat', models: [{ id: 'hub-other/other-model', label: 'other-model' }] }
          ], hidden: [] } });
        });
        await page.route(`**/api/projects/${project.id}/canvas`, async (route) => {
          const response = await route.fetch();
          const body = await response.json();
          body.sessions = body.sessions.map((s: { id: string }) => s.id === session.id ? inject(s) : s);
          await route.fulfill({ response, json: body });
        });
        await page.route(new RegExp(`/api/sessions/${session.id}$`), async (route) => {
          const response = await route.fetch();
          await route.fulfill({ response, json: inject(await response.json()) });
        });
        await page.route(`**/api/sessions/${session.id}/model-switch`, async (route) => {
          if (route.request().method() === 'GET') {
            reads++;
            await route.fulfill({ json: { state: serverState, ...(serverState === 'unknown' ? { target: pendingModel } : {}) } }); return;
          }
          const body = route.request().postDataJSON();
          writes.push(body);
          if ('restore' in body) {
            current = 'hub-demo/original'; serverState = 'available';
            await route.fulfill({ json: { state: 'applied' } });
          } else await route.fulfill({ status: 409, json: { error: { code: 'conflict', message: 'unexpected picker switch' } } });
        });
        // UI-only transport ambiguity fixture, not a fake backend acceptance proof.
        await page.route(`**/api/sessions/${session.id}/prompt`, async (route) => {
          prompts.push(route.request().postDataJSON());
          await route.abort('failed');
        });
        await page.goto(`/#/p/${project.id}/focus/${session.id}`);
        const draft = page.getByLabel('发送消息');
        await draft.fill('保留这份草稿');
        const trigger = page.getByTestId('session-model-trigger');
        const picker = page.getByTestId('session-model-picker');
        const open = async () => { if (mobile) await trigger.tap(); else { await trigger.focus(); await trigger.press('Enter'); } await expect(picker).toBeVisible(); };
        const select = async (id: string) => { const row = picker.locator(`[data-model-id="${id}"]`); await expect(row).not.toHaveAttribute('data-disabled', ''); if (mobile) await row.tap(); else await row.click(); };
        await open();
        await expect(picker.locator(`[data-model-id="${target}"]`)).not.toContainText('新建会话');
        await select(target);
        await expect(picker).toBeHidden();
        await expect(trigger).toContainText('native-model');
        await expect(page.getByTestId('model-switch-confirm')).toHaveCount(0);
        await expect(page.getByTestId('model-switch-deferred')).toHaveCount(0);
        await expectDraft(draft, '保留这份草稿');
        expect(apiWrites).toEqual([]);
        await open();
        await expect(picker.locator(`[data-model-id="${target}"]`)).toContainText('已选');
        await expect(picker.locator(`[data-model-id="${target}"]`)).not.toHaveAttribute('data-current');
        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: '发送', exact: true }).click();
        await expect(page.getByTestId('pending-unknown')).toBeVisible();
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toMatchObject({ text: '保留这份草稿', modelSelection: { agentId: 'opencode', model: target } });
        expect(prompts[0].clientMessageId).toEqual(expect.any(String));
        expect((prompts[0].clientMessageId as string).length).toBeGreaterThan(0);
        expect(apiWrites).toEqual([`/api/sessions/${session.id}/prompt`]);
        // Change the next draft, then retry: the uncertain request retains both its id and model.
        await draft.fill('第二份草稿');
        await open(); await select('hub-other/other-model');
        await page.getByTestId('pending-retry').click();
        await expect.poll(() => prompts.length).toBe(2);
        expect(prompts[1]).toEqual(prompts[0]);
        await expect(page.getByTestId('pending-unknown')).toBeVisible();
        await expectDraft(draft, '第二份草稿');
        expect(writes).toEqual([]);

        // Separately simulate a durable unknown from an explicit/manual switch.
        // Loading its status must expose the existing recovery operation without a picker POST.
        serverState = 'unknown';
        pendingModel = target;
        await page.reload();
        await expect(page.getByTestId('model-switch-status')).toContainText('未确认');
        const readsAfterUnknown = reads;
        await page.waitForTimeout(2200);
        expect(reads).toBe(readsAfterUnknown);
        expect(writes).toEqual([]);
        await expect(page.getByRole('button', { name: '恢复上次确认的模型' })).toBeVisible();
        await page.getByRole('button', { name: '恢复上次确认的模型' }).click();
        await page.getByTestId('model-switch-restore').getByRole('button', { name: '确认恢复' }).click();
        await expect.poll(() => writes.length).toBe(1);
        expect(writes).toEqual([{ restore: true }]);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  });
}

for (const mobile of [false, true]) {
  test.describe(mobile ? '验证触控' : '验证键盘', () => {
  if (mobile) test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } });
  for (const surface of ['focus', 'canvas'] as const) {
    test(`待验证会话选择后随消息发送，拒绝保留草稿：${mobile ? '触控' : '键盘'} ${surface}`, async ({ page, baseURL }) => {
      await loginByApi(page);
      const csrf = (await page.context().cookies()).find((c) => c.name === 'hub_csrf')?.value ?? '';
      const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
      const workerId = await ensureFakeWorker(page, baseURL!);
      const dir = mkdtempSync(join(tmpdir(), 'model-verify-'));
      try {
        const project = await (await page.request.post('/api/projects', { data: { name: `验证 ${Date.now()}`, rootPath: dir, workerId }, headers })).json() as { id: string };
        const task = await (await page.request.post('/api/tasks', { data: { projectId: project.id, title: '验证' }, headers })).json() as { id: string };
        const created = await page.request.post('/api/sessions/derive', { data: { taskId: task.id, agentId: 'fakeacp', model: '' }, headers });
        expect(created.ok(), await created.text()).toBeTruthy();
        const session = await created.json() as { id: string };
        const original = 'hub-demo/original';
        const target = 'my-codex/native-model';
        const current = original;
        const writes: Array<{ path: string; body: unknown }> = [];
        page.on('request', (request) => {
          const path = new URL(request.url()).pathname;
          if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method()) && path.startsWith('/api/')) writes.push({ path, body: request.postDataJSON() });
        });
        const inject = (s: Record<string, unknown>) => ({ ...s, agentId: 'opencode', model: current, optionSpec: [{ id: 'model', label: '模型', category: 'model', kind: 'select', current, choices: [original, target].map((value) => ({ kind: 'value', value: { value, label: value } })) }] });
        await page.route(`**/api/projects/${project.id}/canvas`, async (route) => {
          const response = await route.fetch(); const body = await response.json();
          body.sessions = body.sessions.map((s: { id: string }) => s.id === session.id ? inject(s) : s);
          await route.fulfill({ response, json: body });
        });
        await page.route(new RegExp(`/api/sessions/${session.id}$`), async (route) => {
          const response = await route.fetch(); await route.fulfill({ response, json: inject(await response.json()) });
        });
        await page.route(`**/api/sessions/${session.id}/model-switch`, async (route) => {
          if (route.request().method() === 'GET') {
            await route.fulfill({ json: { state: 'verification_required' } }); return;
          }
          await route.fulfill({ status: 409, json: { error: { code: 'conflict', message: 'unexpected picker switch' } } });
        });
        // Exercise a definite prompt rejection only; real acceptance is covered by the runtime specs.
        await page.route(`**/api/sessions/${session.id}/prompt`, async (route) => {
          await route.fulfill({ status: 409, json: { error: { code: 'conflict', message: '验证条件已变化' } } });
        });
        await page.goto(`/#/p/${project.id}/${surface === 'focus' ? `focus/${session.id}` : 'canvas'}`);
        const scope = surface === 'canvas' ? page.locator(`.react-flow__node-session[data-id="${session.id}"]`) : page.locator('body');
        const draft = scope.getByRole('textbox', { name: surface === 'canvas' ? `对 ${session.id.slice(0, 4)} 说一句` : '发送消息', exact: true });
        await draft.fill('验证前保留草稿');
        const trigger = scope.getByTestId('session-model-trigger');
        const picker = page.getByTestId('session-model-picker');
        const row = picker.locator(`[data-model-id="${target}"]`);
        const open = async () => { if (mobile) await trigger.tap(); else { await trigger.focus(); await trigger.press('Enter'); } await expect(picker).toBeVisible(); };
        const select = async () => { await expect(row).not.toContainText('验证原会话'); if (mobile) await row.tap(); else await row.click(); };
        await open(); await select();
        await expect(picker).toBeHidden();
        await expect(page.getByTestId('model-switch-resume')).toHaveCount(0);
        await expect(page.getByTestId('model-switch-confirm')).toHaveCount(0);
        await expect(page.getByTestId('model-switch-deferred')).toHaveCount(0);
        await expect(trigger).toContainText('native-model');
        await expectDraft(draft, '验证前保留草稿');
        expect(writes).toEqual([]);
        await open();
        await expect(row).toContainText('已选');
        await expect(row).not.toHaveAttribute('data-current');
        await page.keyboard.press('Escape');
        await scope.getByRole('button', { name: '发送', exact: true }).click();
        await expect.poll(() => writes.length).toBe(1);
        expect(writes[0]).toMatchObject({ path: `/api/sessions/${session.id}/prompt`, body: { text: '验证前保留草稿', modelSelection: { agentId: 'opencode', model: target }, clientMessageId: expect.any(String) } });
        expect(((writes[0].body as { clientMessageId: string }).clientMessageId).length).toBeGreaterThan(0);
        await expectDraft(draft, '验证前保留草稿');
        await expect(trigger).toContainText('native-model');
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  }
  });
}

for (const mobile of [false, true]) {
  test.describe(mobile ? '不可用原因触控' : '不可用原因桌面', () => {
    if (mobile) test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } });
    test('跨来源选择展示与行布局不依赖旧切换资格，浏览不写入', async ({ page, baseURL }) => {
      await loginByApi(page);
      const csrf = (await page.context().cookies()).find((c) => c.name === 'hub_csrf')?.value ?? '';
      const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
      const workerId = await ensureFakeWorker(page, baseURL!);
      const dir = mkdtempSync(join(tmpdir(), 'model-reason-'));
      try {
        const project = await (await page.request.post('/api/projects', { data: { name: `原因 ${Date.now()}`, rootPath: dir, workerId }, headers })).json() as { id: string };
        const task = await (await page.request.post('/api/tasks', { data: { projectId: project.id, title: '原因' }, headers })).json() as { id: string };
        const created = await page.request.post('/api/sessions/derive', { data: { taskId: task.id, agentId: 'fakeacp', model: '' }, headers });
        expect(created.ok(), await created.text()).toBeTruthy();
        const session = await created.json() as { id: string };
        const original = 'hub-demo/original', target = 'my-codex/native-model';
        let allowNew = true;
        const inject = (s: Record<string, unknown>) => ({ ...s, ...(!allowNew ? { workerId: null } : {}), agentId: 'opencode', model: original, optionSpec: [{ id: 'model', label: '模型', category: 'model', kind: 'select', current: original, choices: [original, target].map((value) => ({ kind: 'value', value: { value, label: value } })) }] });
        await page.route(`**/api/projects/${project.id}/canvas`, async (route) => {
          const response = await route.fetch(); const body = await response.json();
          body.sessions = body.sessions.map((s: { id: string }) => s.id === session.id ? inject(s) : s);
          await route.fulfill({ response, json: body });
        });
        await page.route(new RegExp(`/api/sessions/${session.id}$`), async (route) => {
          const response = await route.fetch(); await route.fulfill({ response, json: inject(await response.json()) });
        });
        let reason: string | undefined = 'worker_offline';
        const writes: string[] = [];
        await page.route('**/api/**', async (route) => {
          const request = route.request();
          if (request.method() !== 'GET' && request.method() !== 'HEAD') writes.push(`${request.method()} ${new URL(request.url()).pathname}`);
          await route.fallback();
        });
        await page.route(`**/api/sessions/${session.id}/model-switch`, async (route) => {
          if (route.request().method() !== 'GET') writes.push(route.request().method());
          await route.fulfill({ json: { state: 'unavailable', ...(reason ? { reason } : {}) } });
        });
        await page.goto(`/#/p/${project.id}/focus/${session.id}`);
        const trigger = page.getByTestId('session-model-trigger'), picker = page.getByTestId('session-model-picker');
        const reasons: Array<string | undefined> = [
          'worker_offline', 'worker_upgrade_required', 'runtime_starting', 'runtime_unverified',
          'original_model_missing', 'original_model_mismatch', 'original_session_unverified',
          'workspace_unverified', 'runtime_busy', undefined
        ];
        for (const value of reasons) {
          reason = value;
          if (mobile) await trigger.tap(); else await trigger.click();
          await expect(picker).toBeVisible();
          await expect(picker.getByTestId('session-model-source-notice')).toHaveCount(0);
          const row = picker.locator(`[data-model-id="${target}"]`);
          await expect(row).toContainText('本机');
          await expect(row).not.toContainText('新建会话');
          await expect(row).not.toHaveAttribute('data-disabled', '');
          const favorite = row.locator('..').getByRole('button', { name: /^(取消收藏|收藏) / });
          await expect(favorite).toBeVisible();
          const geometry = await row.evaluate((el) => {
            const rect = el.getBoundingClientRect();
            const meta = el.firstElementChild!.getBoundingClientRect();
            const star = el.parentElement!.querySelector('button')!.getBoundingClientRect();
            const list = el.closest('[data-testid="session-model-list"]')!.getBoundingClientRect();
            return { row: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, height: rect.height },
              meta: { left: meta.left, right: meta.right }, star: { left: star.left, right: star.right, width: star.width, height: star.height },
              list: { left: list.left, right: list.right } };
          });
          expect(geometry.row.height).toBeGreaterThanOrEqual(46);
          expect(geometry.star.width).toBeGreaterThanOrEqual(44);
          expect(geometry.star.height).toBeGreaterThanOrEqual(44);
          expect(geometry.meta.left).toBeGreaterThanOrEqual(geometry.row.left);
          expect(geometry.meta.right).toBeLessThanOrEqual(geometry.row.right);
          expect(geometry.row.right).toBeLessThanOrEqual(geometry.star.left);
          expect(geometry.row.left).toBeGreaterThanOrEqual(geometry.list.left);
          expect(geometry.star.right).toBeLessThanOrEqual(geometry.list.right);
          await page.keyboard.press('Escape');
          await expect(picker).toBeHidden();
        }
        expect(writes).toEqual([]);
        allowNew = false;
        reason = 'runtime_busy';
        await page.reload();
        if (mobile) await trigger.tap(); else await trigger.click();
        await expect(picker.getByTestId('session-model-source-notice')).toHaveCount(0);
        const blocked = picker.locator(`[data-model-id="${target}"]`);
        await expect(blocked).not.toHaveAttribute('data-disabled', '');
        await expect(blocked).not.toContainText('新建会话');
        expect(writes).toEqual([]);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  });
}
