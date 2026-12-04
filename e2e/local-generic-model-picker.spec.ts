import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { FAKE_AGENT_ID, ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { openDocumentNewMenu } from './document-tabs.ts';

test.afterAll(() => stopFakeWorker());

for (const viewport of [{ name: '桌面', width: 1280, height: 800, touch: false }, { name: '触屏', width: 390, height: 844, touch: true }]) {
test(`${viewport.name}：通用模型选择器只更改表单，不派生会话`, async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, viewport: { width: viewport.width, height: viewport.height }, hasTouch: viewport.touch, isMobile: viewport.touch });
  const page = await context.newPage();
  await loginByApi(page);
  const workerId = await ensureFakeWorker(page, baseURL!);
  const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')!.value;
  const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
  const dir = mkdtempSync(join(tmpdir(), 'local-generic-model-'));
  try {
    const reset = await page.request.put('/api/me/model-favorites', { headers, data: { agentId: FAKE_AGENT_ID, modelId: 'fake/m2', favorite: false } });
    expect(reset.ok(), await reset.text()).toBe(true);
    const project = await page.request.post('/api/projects', { headers, data: { name: '通用模型选择器', rootPath: dir, workerId } });
    expect(project.ok(), await project.text()).toBe(true);
    const { id } = await project.json() as { id: string };
    const task = await page.request.post('/api/tasks', { headers, data: { projectId: id, title: '选模型不启动' } });
    expect(task.ok(), await task.text()).toBe(true);
    const { id: taskId } = await task.json() as { id: string };
    const initial = await page.request.post('/api/sessions/derive', { headers, data: { taskId, workerId, agentId: FAKE_AGENT_ID, model: '' } });
    expect(initial.ok(), await initial.text()).toBe(true);
    const { id: sessionId } = await initial.json() as { id: string };
    const writes: string[] = [];
    await page.route(/\/api\/(?:sessions\/(?:derive|[^/]+\/(?:options|prompt))|projects\/[^/]+\/session-tabs)$/, (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      writes.push(route.request().url());
      return route.abort();
    });
    await page.goto(`/#/p/${id}/canvas`);
    await page.locator('.react-flow__node-task').filter({ hasText: '选模型不启动' }).getByRole('button', { name: '＋ 会话' }).click();
    const dialog = page.getByRole('dialog', { name: '开始会话' });
    const agent = dialog.locator('#derive-agent');
    if (!(await agent.isVisible())) await dialog.getByTestId('derive-agent-section').getByRole('button', { name: /agent 与模型/ }).click();
    await agent.selectOption(FAKE_AGENT_ID);
    const trigger = dialog.locator('#derive-model');
    await expect(trigger).toBeEnabled();
    await trigger.click();
    const picker = page.getByRole('dialog', { name: '选择模型' });
    const search = picker.getByRole('combobox');
    await search.fill('m2');
    const matching = picker.getByRole('option');
    await expect(matching).toHaveCount(1);
    await expect(matching).toContainText('m2');
    const before = await trigger.getAttribute('aria-label');
    const star = picker.getByRole('button', { name: '收藏 fake/m2' });
    await expect(star).toBeVisible();
    if (viewport.touch) {
      const box = (await star.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
      await star.tap();
    } else {
      await star.focus();
      await page.keyboard.press('Space');
    }
    await expect(picker.getByRole('button', { name: '取消收藏 fake/m2' })).toBeVisible();
    await expect(picker).toBeVisible();
    await expect(trigger).toHaveAttribute('aria-label', before!);
    expect(writes).toEqual([]);
    await search.focus();
    await search.dispatchEvent('compositionstart');
    await search.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true, bubbles: true });
    await search.dispatchEvent('keydown', { key: 'Escape', code: 'Escape', isComposing: true, bubbles: true });
    await expect(picker).toBeVisible();
    await search.dispatchEvent('compositionend');
    if (viewport.touch) await matching.tap();
    else { await search.press('ArrowDown'); await search.press('Enter'); }
    await expect(picker).toBeHidden();
    await expect(dialog).toBeVisible();
    await expect(trigger).toHaveAccessibleName(/模型：.*m2/);
    await expect(trigger).toBeFocused();
    await trigger.click();
    await expect(picker).toBeVisible();
    const recent = picker.getByRole('group', { name: '最近用过' });
    const recentModel = recent.getByRole('option', { name: /m2/ });
    await expect(recentModel).toBeVisible();
    await expect(recentModel).toContainText('✓');
    if (viewport.touch) expect((await recentModel.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await picker.getByRole('combobox').press('Escape');
    await expect(picker).toBeHidden();
    await expect(dialog).toBeVisible();
    await expect(trigger).toBeFocused();
    expect(writes).toEqual([]);
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await page.locator(`.react-flow__node-session[data-id="${sessionId}"]`).getByRole('button', { name: '在画布中展开' }).click();
    const active = page.getByTestId('canvas-window');
    await openDocumentNewMenu(page, active, { touch: viewport.touch });
    await page.getByTestId('session-tab-new-session').click();
    const create = page.getByTestId('session-tab-create');
    await expect(create).toBeVisible();
    const otherTrigger = create.getByRole('button', { name: /^模型：/ });
    const otherBefore = await otherTrigger.getAttribute('aria-label');
    await otherTrigger.click();
    const otherPicker = page.getByRole('dialog', { name: '选择模型' });
    const favorite = otherPicker.getByRole('group', { name: '收藏', exact: true });
    await expect(favorite.getByRole('option', { name: 'fake/m2' })).toBeVisible();
    await expect(favorite.getByRole('button', { name: '取消收藏 fake/m2' })).toBeVisible();
    await expect(otherTrigger).toHaveAttribute('aria-label', otherBefore!);
    expect(writes).toEqual([]);
  } finally {
    await page.request.put('/api/me/model-favorites', { headers, data: { agentId: FAKE_AGENT_ID, modelId: 'fake/m2', favorite: false } });
    rmSync(dir, { recursive: true, force: true });
    await context.close();
  }
});
}
