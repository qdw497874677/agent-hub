import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { FAKE_AGENT_ID, ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';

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
    const project = await page.request.post('/api/projects', { headers, data: { name: '通用模型选择器', rootPath: dir, workerId } });
    expect(project.ok(), await project.text()).toBe(true);
    const { id } = await project.json() as { id: string };
    const task = await page.request.post('/api/tasks', { headers, data: { projectId: id, title: '选模型不启动' } });
    expect(task.ok(), await task.text()).toBe(true);
    const writes: string[] = [];
    await page.route('**/api/sessions/derive', (route) => {
      writes.push(route.request().method());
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await context.close();
  }
});
}
