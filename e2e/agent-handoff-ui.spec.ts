import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { loginByApi } from './login.ts';
import { ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { showSessionAgent } from './session-composer-controls.ts';
import { expectDraft } from './composer-draft.ts';

test.afterAll(() => stopFakeWorker());

for (const width of [1280, 390]) {
  test.describe(`${width}px`, () => {
  if (width < 640) test.use({ isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  test(`交接确认、首条与来源 ${width}px`, async ({ page, baseURL }, testInfo) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: 844 });
    await loginByApi(page);
    const csrf = (await page.context().cookies()).find((c) => c.name === 'hub_csrf')?.value ?? '';
    const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
    const workerId = await ensureFakeWorker(page, baseURL!);
    const dir = mkdtempSync(join(tmpdir(), 'handoff-ui-'));
    try {
      const project = await (await page.request.post('/api/projects', { data: { name: `交接 ${width} ${Date.now()}`, rootPath: dir, workerId }, headers })).json() as { id: string };
      const task = await (await page.request.post('/api/tasks', { data: { projectId: project.id, title: '交接' }, headers })).json() as { id: string };
      const response = await page.request.post('/api/sessions/derive', { data: { taskId: task.id, agentId: 'fakeacp', model: '' }, headers });
      expect(response.ok(), await response.text()).toBeTruthy();
      const source = await response.json() as { id: string };
      const target = `${source.id}-handoff`;
      let made = false, accepted = false, completed = false, historyAvailable = false;
      let startup: 'pending' | 'claimed' | 'ready' | 'failed' | 'unknown' = 'pending';
      let unavailableWorkerReads: Promise<void> | undefined;
      let holdMetadata: Promise<void> | undefined;
      let heldMetadataReads = 0;
      const creates: any[] = [], firsts: any[] = [], ordinary: string[] = [];
      await page.route('**/api/workers', async (route) => {
        const unavailable = unavailableWorkerReads;
        const result = await route.fetch();
        const workers = await result.json();
        const worker = workers.find((w: any) => w.workerId === workerId);
        if (unavailable) await unavailable;
        worker.agentModels = [...(worker.agentModels ?? []), { agentId: 'other-agent', models: ['other/model', 'other/fast', 'hub-nova/not-native'], defaultModel: 'other/model', readiness: unavailable ? { state: 'unavailable', reason: 'fixture' } : { state: 'ready' }, nativeHandoff: true }, { agentId: 'old-agent', models: ['old/model'], defaultModel: 'old/model', readiness: { state: 'ready' } }];
        await route.fulfill({ response: result, json: workers });
      });
      const patchSource = (session: any) => ({ ...session, optionSpec: [{ id: 'model', label: '模型', category: 'model', kind: 'select', current: 'native/a', choices: [
        { kind: 'value', value: { value: 'native/a', label: 'Lumen R2' } },
        { kind: 'value', value: { value: 'native/fast', label: 'Lumen Fast' } },
        { kind: 'value', value: { value: 'hub-nova/lumen-2', label: 'Lumen R2' } }
      ] }] });
      await page.route(`**/api/projects/${project.id}/canvas`, async (route) => {
        const result = await route.fetch();
        const body = await result.json();
        const original = body.sessions.find((s: any) => s.id === source.id);
        body.sessions = body.sessions.map((s: any) => s.id === source.id ? patchSource(s) : s);
        if (made && original) body.sessions.push({ ...patchSource(original), id: target, agentId: 'other-agent', model: 'other/model' });
        await route.fulfill({ response: result, json: body });
      });
      await page.route('**/api/sessions/*/agent-handoff', async (route) => {
        const id = route.request().url().split('/').at(-2);
        if (route.request().method() === 'POST') {
          creates.push(route.request().postDataJSON());
          if (creates.length === 1) { await route.fulfill({ status: 429, json: { error: { code: 'busy', message: 'secret network detail' } } }); return; }
          if (creates.length === 2) { await route.fulfill({ status: 500 }); return; }
          if (creates.length === 3) { await route.fulfill({ status: 409, json: { error: { code: 'conflict', message: 'secret backend detail' } } }); return; }
          made = true;
          await route.fulfill({ json: { sessionId: target } });
          return;
        }
        if (id === target && holdMetadata) {
          heldMetadataReads += 1;
          await holdMetadata;
        }
        await route.fulfill({ json: { handoff: id === target ? { sourceSessionId: source.id, firstAccepted: accepted, ...(completed ? { firstCompleted: true } : {}), startup, historyAvailable } : null } }).catch(() => {});
      });
      await page.route(`**/api/sessions/${target}/agent-handoff/first`, async (route) => {
        firsts.push(route.request().postDataJSON());
        if (firsts.length === 1) { await route.fulfill({ status: 408 }); return; }
        if (firsts.length === 2) { await route.fulfill({ status: 500 }); return; }
        if (firsts.length === 3) { await route.fulfill({ status: 409, json: { error: { code: 'conflict', message: 'secret first detail' } } }); return; }
        accepted = true;
        await route.fulfill({ json: { ok: true, seq: 1, deliveryId: 'delivery', state: 'queued', turn: 1 } });
      });
      await page.route(`**/api/sessions/${target}/prompt`, async (route) => { ordinary.push(route.request().url()); await route.abort(); });
      await page.goto(`/#/p/${project.id}/focus/${source.id}`);
      const draft = page.getByLabel('发送消息');
      await draft.fill('原会话草稿');
      const trigger = page.getByTestId('session-model-trigger');
      const pickerDialog = page.getByRole('dialog', { name: '选择 Agent 与模型' });
      const search = pickerDialog.getByRole('combobox');
      await trigger.click();
      await expect(pickerDialog).not.toHaveAttribute('aria-modal', 'true');
      if (width < 640) {
        await expect(pickerDialog).toBeFocused();
        await expect(search).not.toBeFocused();
      } else {
        await expect(search).toBeFocused();
      }
      const reported = pickerDialog.getByRole('option', { name: /Lumen R2.*本机 · native.*native\/a.*最近报告/ });
      await expect(reported).toBeVisible();
      await expect(reported).not.toHaveAttribute('data-current');
      await expect(pickerDialog.getByRole('option', { name: /Lumen R2.*Hub · hub-nova.*hub-nova\/lumen-2/ })).toBeVisible();
      await search.fill('hub · hub-nova');
      await expect(pickerDialog.getByRole('option')).toHaveCount(1);
      await pickerDialog.getByRole('button', { name: '清空搜索' }).click();
      await search.fill('native/fast');
      await expect(pickerDialog.getByRole('option')).toHaveCount(1);
      await search.fill('other/model');
      await expect(pickerDialog.getByRole('status').filter({ hasText: '没有匹配的模型' })).toBeVisible();
      await pickerDialog.getByRole('button', { name: '清空搜索' }).click();
      await expect(search).toBeFocused();
      await expect(pickerDialog).toHaveCSS('opacity', '1');
      await page.screenshot({ path: testInfo.outputPath(`picker-${width}.png`) });
      await search.fill('native');
      await showSessionAgent(page, 'old-agent');
      await expect(search).toHaveValue('');
      await expect(search).toHaveAccessibleName('搜索 old-agent 的模型');
      const unsupported = pickerDialog.getByRole('option', { name: /old\/model/ });
      await expect(unsupported).toBeDisabled();
      await expect(pickerDialog.getByTestId('session-model-status')).toContainText('暂不支持带上下文交接');
      await expect(pickerDialog.getByTestId('session-model-status')).not.toContainText('Worker');
      await page.screenshot({ path: testInfo.outputPath(`picker-unsupported-${width}.png`) });
      const status = (await pickerDialog.getByTestId('session-model-status').boundingBox())!;
      const panel = (await pickerDialog.boundingBox())!;
      // 警告独占一行：不再被挤在右侧窄列里逐字换行。
      expect(status.width).toBeGreaterThan(panel.width * 0.6);
      await search.press('ArrowDown');
      await search.press('Enter');
      await expect(pickerDialog).toBeVisible();
      const openPicker = () => showSessionAgent(page, 'other-agent');
      const model = pickerDialog.getByRole('option', { name: /other\/model.*新建会话/ });
      await openPicker();
      await expect(pickerDialog.getByTestId('session-model-current')).toContainText('Lumen R2');
      await expect(pickerDialog.getByText('hub-nova/not-native')).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath(`picker-cross-agent-${width}.png`) });
      const shortHeight = width < 640 ? 340 : 360;
      await page.setViewportSize({ width, height: shortHeight });
      await search.fill('other/model');
      await expect(model).toBeVisible();
      await search.press('ArrowDown');
      await expect(model).toHaveAttribute('data-highlighted', '');
      const panelBounds = (await pickerDialog.boundingBox())!;
      const clearBounds = (await pickerDialog.getByRole('button', { name: '清空搜索' }).boundingBox())!;
      expect(panelBounds.x).toBeGreaterThanOrEqual(0);
      expect(panelBounds.x + panelBounds.width).toBeLessThanOrEqual(width + 1);
      expect(panelBounds.y).toBeGreaterThanOrEqual(0);
      expect(panelBounds.y + panelBounds.height).toBeLessThanOrEqual(shortHeight + 1);
      expect(clearBounds.height).toBeGreaterThanOrEqual(44);
      const modelBounds = (await model.boundingBox())!;
      const listBounds = (await pickerDialog.getByRole('listbox').boundingBox())!;
      expect((await search.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      expect(modelBounds.height).toBeGreaterThanOrEqual(44);
      expect(modelBounds.y).toBeGreaterThanOrEqual(listBounds.y - 0.5);
      expect(modelBounds.y + modelBounds.height).toBeLessThanOrEqual(listBounds.y + listBounds.height + 0.5);
      await expect(model).toBeInViewport({ ratio: 0.99 });
      await page.screenshot({ path: testInfo.outputPath(`picker-short-${width}.png`) });
      await page.keyboard.press('Escape');
      await expect(trigger).toBeFocused();
      await expect(pickerDialog).toBeHidden();
      await page.setViewportSize({ width, height: 844 });
      expect(creates).toHaveLength(0);
      expect(firsts).toHaveLength(0);
      await expectDraft(draft, '原会话草稿');
      await openPicker();
      await model.click();
      await expect(page.getByTestId('handoff-confirm')).toContainText('同一台机器、同一工作区');
      await expect(pickerDialog).toBeHidden();
      await page.screenshot({ path: testInfo.outputPath(`handoff-confirm-${width}.png`), animations: 'disabled' });
      expect(creates).toHaveLength(0);
      await page.getByTestId('handoff-confirm').getByRole('button', { name: '取消' }).click();
      await expect(trigger).toBeFocused();
      expect(creates).toHaveLength(0);
      await expectDraft(draft, '原会话草稿');
      await openPicker();
      await model.click();
      // Keep polling from changing the rendered offer before confirmation starts.
      const workerReads = Promise.withResolvers<void>();
      unavailableWorkerReads = workerReads.promise;
      const confirmation = page.getByTestId('handoff-confirm');
      try {
        await confirmation.getByRole('button', { name: '确认新建会话' }).click();
        await expect(confirmation.getByRole('button', { name: '正在确认…' })).toBeDisabled();
      } finally {
        workerReads.resolve();
      }
      await expect(confirmation.getByRole('button', { name: '再次确认' })).toBeVisible();
      await expect(confirmation).toContainText('尚未确认此 Agent 可用');
      expect(creates).toHaveLength(0);
      unavailableWorkerReads = undefined;
      await confirmation.getByRole('button', { name: '取消' }).click();
      await openPicker();
      await model.click();
      await page.getByRole('button', { name: '确认新建会话' }).click();
      await expect(page.getByTestId('handoff-confirm')).toContainText('未能确认是否创建成功');
      await expect(page.getByTestId('handoff-confirm')).not.toContainText('secret network detail');
      await page.reload();
      await openPicker();
      await model.click();
      await page.getByRole('button', { name: '确认新建会话' }).click();
      await expect(page.getByTestId('handoff-confirm')).toContainText('未能确认是否创建成功');
      expect(creates[0]).toEqual(creates[1]);
      await page.getByTestId('handoff-confirm').getByRole('button', { name: '取消' }).click();
      await draft.fill('原会话草稿');
      await openPicker();
      await model.click();
      const focusMetadata = Promise.withResolvers<void>();
      holdMetadata = focusMetadata.promise;
      await page.getByRole('button', { name: '确认新建会话' }).click();
      await expect(page.getByTestId('handoff-confirm')).toContainText('本次创建请求被拒绝');
      await expect(page.getByTestId('handoff-confirm')).not.toContainText('secret backend detail');
      expect(creates[0]).toEqual(creates[2]);
      await page.getByRole('button', { name: '再次确认' }).click();
      await expect.poll(() => creates.length).toBe(4);
      expect(creates[0]).toEqual(creates[3]);
      await expect(page.getByText('正在核对会话来源，暂不能发送…')).toBeVisible();
      await expect.poll(() => heldMetadataReads).toBeGreaterThan(0);
      expect(firsts).toHaveLength(0);
      expect(ordinary).toHaveLength(0);
      holdMetadata = undefined;
      focusMetadata.resolve();
      const gate = page.getByTestId('handoff-gate');
      await expect(gate).toContainText('没有可用历史');
      await gate.getByLabel('交接后的首条消息').fill('目标首条');
      await expect(gate.getByRole('button', { name: '提交首条消息' })).toBeDisabled();
      await gate.getByLabel('我确认不带历史继续').check();
      await gate.getByRole('button', { name: '提交首条消息' }).click();
      await expect(gate).toContainText('不会自动重发');
      const storage = await page.evaluate(() => JSON.stringify(sessionStorage));
      expect(storage).not.toContain('目标首条');
      await page.reload();
      await expect(gate).toContainText('刷新后请重新输入');
      await gate.getByLabel('交接后的首条消息').fill('不同内容');
      await gate.getByRole('button', { name: '再次确认首条消息' }).click();
      await expect(gate).toContainText('内容与原首条不一致');
      expect(firsts).toHaveLength(1);
      await gate.getByLabel('交接后的首条消息').fill('目标首条');
      await gate.getByRole('button', { name: '再次确认首条消息' }).click();
      await expect(gate).toContainText('不会自动重发');
      await gate.getByRole('button', { name: '再次确认首条消息' }).click();
      await expect(gate).toContainText('本次首条请求被拒绝');
      await expect(gate).not.toContainText('secret first detail');
      await expect(gate).toContainText('原请求不带历史');
      await expect(gate.getByLabel('交接后的首条消息')).toHaveValue('目标首条');
      await gate.getByRole('button', { name: '再次确认首条消息' }).click();
      await expect.poll(() => firsts.length).toBe(4);
      expect(firsts[0]).toEqual(firsts[1]);
      expect(firsts[0]).toEqual(firsts[2]);
      expect(firsts[0]).toEqual(firsts[3]);
      expect(firsts[0]).toMatchObject({ text: '目标首条', withHistory: false });
      await expect(gate).toContainText('首条已接收');
      await expect(gate).toContainText('首条已排队');
      await expect(gate).toContainText('暂不能发送');
      await expect(gate.getByRole('button', { name: '重新查看' })).toBeVisible();
      expect(ordinary).toHaveLength(0);
      startup = 'ready';
      await gate.getByRole('button', { name: '重新查看' }).click();
      await expect(gate).toContainText('不代表首轮已结束');
      await expect(gate.getByLabel('发送消息')).toBeVisible();
      completed = true;
      startup = 'unknown';
      await expect(gate).toContainText('首轮已结束', { timeout: 10_000 });
      await expect(gate.getByLabel('发送消息')).toBeVisible();
      await expect(gate).not.toContainText('启动结果未知');
      await gate.getByRole('link', { name: '返回来源会话' }).click();
      // Reload intentionally resets the app's in-memory drafts; navigation alone does not.
      await expectDraft(draft, '');
      // The same gate guards canvas cards, including loading, available history and failed/unknown startup.
      accepted = false;
      completed = false;
      startup = 'pending';
      historyAvailable = true;
      const canvasMetadata = Promise.withResolvers<void>();
      holdMetadata = canvasMetadata.promise;
      heldMetadataReads = 0;
      await page.goto(`/#/p/${project.id}/canvas`);
      await page.reload();
      await expect(page.getByText('正在核对会话来源，暂不能发送…').first()).toBeVisible();
      await expect.poll(() => heldMetadataReads).toBeGreaterThan(0);
      holdMetadata = undefined;
      canvasMetadata.resolve();
      const cardGate = page.getByTestId('handoff-gate');
      await expect(cardGate.getByLabel('携带可用历史')).toBeChecked();
      await expect(cardGate).toContainText('历史可能截短或省略');
      await cardGate.getByLabel('携带可用历史').uncheck();
      await expect(cardGate.getByLabel('我确认不带历史继续')).toBeVisible();
      startup = 'failed';
      await page.reload();
      await expect(cardGate).toContainText('运行时启动失败，不会自动重试');
      await expect(cardGate.getByRole('button', { name: /提交首条|再次确认/ })).toHaveCount(0);
      startup = 'unknown';
      await page.reload();
      await expect(cardGate).toContainText('启动结果未知，不会自动重试');
      await expect(cardGate.getByRole('link', { name: '返回来源会话' })).toBeVisible();
      expect(firsts).toHaveLength(4);
      expect(creates).toHaveLength(4);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  });
}
