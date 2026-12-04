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
        let fail = true;
        let unknownAfterRestart = false;
        let pendingModel = '';
        let reads = 0;
        const writes: unknown[] = [];
        let release!: () => void;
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
            if (serverState === 'restarting') {
              if (unknownAfterRestart) serverState = 'unknown';
              else { current = pendingModel; serverState = 'available'; }
            }
            await route.fulfill({ json: { state: serverState, ...(serverState === 'unknown' ? { target: pendingModel } : {}) } }); return;
          }
          const body = route.request().postDataJSON();
          writes.push(body);
          if ('model' in body) {
            if (!fail) {
              pendingModel = body.model; serverState = 'restarting';
              await route.fulfill({ json: { state: 'restarting', target: pendingModel } }); return;
            }
            await new Promise<void>((resolve) => { release = resolve; });
            serverState = 'available';
            await route.fulfill({ status: 503, json: { error: { code: 'worker_unavailable', message: '运行时暂不可用' } } });
          } else {
            current = 'hub-demo/original'; serverState = 'available';
            await route.fulfill({ json: { state: 'applied' } });
          }
        });
        await page.goto(`/#/p/${project.id}/focus/${session.id}`);
        const draft = page.getByLabel('发送消息');
        await draft.fill('保留这份草稿');
        const trigger = page.getByTestId('session-model-trigger');
        const picker = page.getByTestId('session-model-picker');
        const open = async () => { if (mobile) await trigger.tap(); else { await trigger.focus(); await trigger.press('Enter'); } await expect(picker).toBeVisible(); };
        const select = async (id: string) => { const row = picker.locator(`[data-model-id="${id}"]`); await expect(row).not.toHaveAttribute('data-disabled', ''); if (mobile) await row.tap(); else await row.click(); };
        await open();
        await expect(picker.locator('[data-model-id="my-codex/native-model"]')).not.toContainText('新建会话');
        await select('my-codex/native-model');
        // 专注页不弹确认框：记成「发送时切换」，内嵌在输入框上方，可撤销（参照 t3code）。
        const bar = page.getByTestId('model-switch-deferred');
        await expect(bar).toBeVisible();
        await expect(picker).toBeHidden();
        await expect(page.getByTestId('model-switch-confirm')).toHaveCount(0);
        await expect(bar).toContainText('发送时切换到 my-codex/native-model');
        await expect(trigger).toHaveAccessibleName(/original/);
        expect(writes).toEqual([]);
        await bar.getByRole('button', { name: '撤销' }).click();
        await expect(bar).toBeHidden();
        await expectDraft(draft, '保留这份草稿');
        expect(writes).toEqual([]);
        // 「现在切换」：不等发送；失败时不发消息，草稿不动。
        await open(); await select('my-codex/native-model');
        await bar.getByRole('button', { name: '现在切换' }).click();
        await expect.poll(() => writes.length).toBe(1);
        expect(writes).toEqual([{ model: 'my-codex/native-model' }]);
        await expect(page.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
        release();
        await expect(page.getByTestId('model-switch-status')).toContainText('运行时暂不可用');
        await expect(bar).toBeHidden();
        await expect(page.getByRole('button', { name: '恢复上次确认的模型' })).toHaveCount(0);
        await page.getByRole('button', { name: '重新查看状态' }).click();
        await expect(page.getByTestId('model-switch-status')).toHaveCount(0);
        await expect(trigger).toContainText('original');
        await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
        expect(writes).toHaveLength(1);
        await expectDraft(draft, '保留这份草稿');
        fail = false;
        // 发送时切换：先切、等运行时报告新模型，再把这条发出去。
        await open(); await select('my-codex/native-model');
        await expect(bar).toContainText('发送时切换');
        const before = await page.getByTestId('msg-user').count();
        await page.getByRole('button', { name: '发送', exact: true }).click();
        await expect.poll(() => writes.length).toBe(2);
        expect(writes[1]).toEqual({ model: 'my-codex/native-model' });
        await expect(trigger).toContainText('native-model');
        await expect(bar).toBeHidden();
        await expect.poll(() => page.getByTestId('msg-user').count()).toBeGreaterThan(before);
        await expect(page.getByTestId('msg-user').last()).toContainText('保留这份草稿');
        await draft.click();
        await page.keyboard.type('第二份草稿');
        await open(); await select('hub-other/other-model');
        await bar.getByRole('button', { name: '现在切换' }).click();
        await expect.poll(() => writes.length).toBe(3);
        expect(writes[2]).toEqual({ model: 'hub-other/other-model' });
        await expect(trigger).toContainText('other-model');
        await expectDraft(draft, '第二份草稿');
        // 画布卡片没有内嵌条，仍走确认框。
        const confirm = page.getByTestId('model-switch-confirm');
        await page.goto(`/#/p/${project.id}/canvas`);
        const cardTrigger = page.getByTestId('session-model-trigger').first();
        await expect(cardTrigger).toContainText('other-model');
        if (mobile) await cardTrigger.tap(); else await cardTrigger.click();
        await expect(picker).toBeVisible();
        await select('my-codex/native-model');
        await expect(confirm).toBeVisible();
        await confirm.getByRole('button', { name: '确认切换' }).click();
        await expect.poll(() => writes.length).toBe(4);
        expect(writes[3]).toEqual({ model: 'my-codex/native-model' });
        await expect(cardTrigger).toContainText('native-model');
        // The native runtime snapshot contains no Hub choices. Round-trip via authorised catalog.
        if (mobile) await cardTrigger.tap(); else await cardTrigger.click();
        await expect(picker).toBeVisible();
        await expect(picker.locator('[data-model-id="hub-demo/original"]')).toContainText('Hub');
        await select('hub-demo/original');
        await confirm.getByRole('button', { name: '确认切换' }).click();
        await expect(cardTrigger).toContainText('original');
        expect(writes).toHaveLength(5);
        expect(writes[4]).toEqual({ model: 'hub-demo/original' });

        unknownAfterRestart = true;
        if (mobile) await cardTrigger.tap(); else await cardTrigger.click();
        await expect(picker).toBeVisible();
        await select('my-codex/native-model');
        await confirm.getByRole('button', { name: '确认切换' }).click();
        await expect(page.getByTestId('model-switch-status')).toContainText('未确认');
        const readsAfterUnknown = reads;
        await page.waitForTimeout(2200);
        expect(reads).toBe(readsAfterUnknown);
        expect(writes).toHaveLength(6);
        expect(writes[5]).toEqual({ model: 'my-codex/native-model' });
        await expect(page.getByRole('button', { name: '恢复上次确认的模型' })).toBeVisible();
        await page.getByRole('button', { name: '恢复上次确认的模型' }).click();
        await page.getByTestId('model-switch-restore').getByRole('button', { name: '确认恢复' }).click();
        await expect.poll(() => writes.length).toBe(7);
        expect(writes[6]).toEqual({ restore: true });
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  });
}

for (const mobile of [false, true]) {
  test.describe(mobile ? '验证触控' : '验证键盘', () => {
  if (mobile) test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } });
  for (const surface of ['focus', 'canvas'] as const) {
    test(`一次确认恢复原对话并切换：${mobile ? '触控' : '键盘'} ${surface}`, async ({ page, baseURL }) => {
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
        let current = original;
        let state: 'verification_required' | 'restarting' | 'available' | 'unavailable' = 'verification_required';
        let receipt = false;
        let reject = true;
        const writes: unknown[] = [];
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
            if (state === 'restarting' && receipt) { state = 'available'; current = target; }
            await route.fulfill({ json: { state, ...(state === 'restarting' ? { target } : {}) } }); return;
          }
          const body = route.request().postDataJSON(); writes.push(body);
          if ('expectedModel' in body) {
            if (reject) { await route.fulfill({ status: 409, json: { error: { code: 'conflict', message: '验证条件已变化' } } }); return; }
            state = 'restarting'; await route.fulfill({ json: { state, target } }); return;
          }
          current = body.model; state = 'available'; await route.fulfill({ json: { state: 'applied' } });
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
        const verify = page.getByTestId('model-switch-resume');
        await expect(picker).toBeHidden(); await expect(verify).toBeVisible();
        await expect(verify).toContainText('保存的模型'); await expect(verify).toContainText('空闲进程和此会话的终端');
        await expect(verify).toContainText(target); await expect(verify).toContainText('不会新建会话或发送消息');
        expect(writes).toEqual([]);
        await verify.getByRole('button', { name: '取消' }).click();
        await expect(trigger).toBeFocused(); await expectDraft(draft, '验证前保留草稿');
        await open(); await select(); await verify.getByRole('button', { name: '恢复原对话并切换', exact: true }).click();
        await expect(scope.getByTestId('model-switch-status')).toContainText('验证条件已变化');
        expect(writes).toEqual([{ model: target, expectedModel: original }]);
        await scope.getByRole('button', { name: '重新查看状态' }).click();
        await expect(scope.getByTestId('model-switch-status')).toHaveCount(0);
        expect(writes).toHaveLength(1);
        await expectDraft(draft, '验证前保留草稿');
        reject = false;
        await open(); await select(); await verify.getByRole('button', { name: '恢复原对话并切换', exact: true }).click();
        await expect(scope.getByTestId('model-switch-status')).toContainText('正在重启');
        await expect(scope.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
        expect(writes).toEqual([{ model: target, expectedModel: original }, { model: target, expectedModel: original }]);
        receipt = true;
        await expect(page.getByTestId('model-switch-status')).toHaveCount(0);
        await expect(trigger).toContainText('native-model');
        await expectDraft(draft, '验证前保留草稿');
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  }
  });
}

for (const mobile of [false, true]) {
  test.describe(mobile ? '不可用原因触控' : '不可用原因桌面', () => {
    if (mobile) test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } });
    test('跨来源原因可见，旧响应不猜测原因，浏览不写入', async ({ page, baseURL }) => {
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
        const reasons: Array<[string | undefined, string]> = [
          ['worker_offline', '机器离线'], ['worker_upgrade_required', '机器需要升级'],
          ['runtime_starting', '运行时正在启动'], ['runtime_unverified', '运行时状态未确认'],
          ['original_model_missing', '原模型缺失'], ['original_model_mismatch', '原模型与保存的模型不一致'],
          ['original_session_unverified', '原会话未确认'], ['workspace_unverified', '工作目录未确认'],
          ['runtime_busy', '运行时正忙'], [undefined, '当前会话暂不能跨来源切换。']
        ];
        for (const [value, text] of reasons) {
          reason = value;
          if (mobile) await trigger.tap(); else await trigger.click();
          await expect(picker).toBeVisible();
          const notice = picker.getByTestId('session-model-source-notice');
          await expect(notice).toContainText(text);
          const row = picker.locator(`[data-model-id="${target}"]`);
          await expect(row).toContainText('本机');
          await expect(row).toContainText('新建会话');
          const geometry = await row.evaluate((el) => {
            const rect = el.getBoundingClientRect();
            const [meta, action] = [...el.children].map((child) => child.getBoundingClientRect());
            return { height: rect.height, overlap: meta.right > action.left, label: el.textContent };
          });
          expect(geometry.height).toBeGreaterThanOrEqual(46);
          expect(geometry.overlap).toBe(false);
          if (!value) await expect(notice).not.toContainText('机器离线');
          await page.keyboard.press('Escape');
          await expect(picker).toBeHidden();
        }
        expect(writes).toEqual([]);
        allowNew = false;
        reason = 'runtime_busy';
        await page.reload();
        if (mobile) await trigger.tap(); else await trigger.click();
        await expect(picker.getByTestId('session-model-source-notice')).toContainText('运行时正忙');
        await expect(picker.getByTestId('session-model-source-notice')).not.toContainText('可选择新建会话');
        const blocked = picker.locator(`[data-model-id="${target}"]`);
        await expect(blocked).toHaveAttribute('data-disabled', '');
        await expect(blocked).not.toContainText('新建会话');
        expect(writes).toEqual([]);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  });
}
