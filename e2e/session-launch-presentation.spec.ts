import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { openDocumentNewMenu } from './document-tabs.ts';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';

test.afterAll(() => stopFakeWorker());

for (const width of [320, 390, 768, 1280]) {
  const touch = width !== 1280;
  test(`两个入口 ${width}px：配置可见、模型返回焦点且不会误创建`, async ({ browser, baseURL }, testInfo) => {
    const context = await browser.newContext({ baseURL, viewport: { width, height: 844 }, hasTouch: touch, isMobile: touch, reducedMotion: 'reduce' });
    const page = await context.newPage();
    const dir = mkdtempSync(join(tmpdir(), 'launch-presentation-'));
    try {
      await loginByApi(page);
      const workerId = await ensureFakeWorker(page, baseURL!);
      const csrf = (await context.cookies()).find((cookie) => cookie.name === 'hub_csrf')!.value;
      const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
      const post = async <T>(url: string, data: unknown): Promise<T> => {
        const response = await page.request.post(url, { headers, data });
        expect(response.status(), await response.text()).toBe(201);
        return await response.json() as T;
      };
      const project = await post<{ id: string }>('/api/projects', { name: `启动配置 ${width}` });
      const task = await post<{ id: string }>('/api/tasks', { projectId: project.id, title: '启动配置验证' });
      const workspace = await post<{ id: string }>(`/api/projects/${project.id}/workspaces`, { workerId, mode: 'link', kind: 'long_lived', path: dir });
      const session = await post<{ id: string }>('/api/sessions/derive', { taskId: task.id, workerId, workspaceId: workspace.id, agentId: FAKE_AGENT_ID, model: '' });
      let writes = 0;
      let derives = 0;
      await page.route(`**/api/projects/${project.id}/session-tabs`, (route) => { if (route.request().method() === 'POST') writes++; return route.continue(); });
      await page.route('**/api/sessions/derive', (route) => { if (route.request().method() === 'POST') derives++; return route.continue(); });
      await page.goto(`/#/p/${project.id}/canvas`);
      await page.locator('.react-flow__node-task').filter({ hasText: '启动配置验证' }).getByRole('button', { name: '＋ 会话' }).click();
      const derive = page.getByRole('dialog', { name: '开始会话' });
      await expect(derive).toBeVisible();
      const deriveAgent = derive.locator('#derive-agent');
      if (width < 768) {
        const disclosure = derive.getByTestId('derive-agent-section').getByRole('button', { name: /agent 与模型/ });
        if ((await disclosure.getAttribute('aria-expanded')) === 'true') await disclosure.click();
        await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
        await disclosure.click();
        await expect(disclosure).toHaveAttribute('aria-expanded', 'true');
      }
      await deriveAgent.selectOption(FAKE_AGENT_ID);
      const deriveModel = derive.locator('#derive-model');
      await expect(deriveModel).toBeEnabled();
      if (width === 390) {
        await expect(deriveModel).toHaveAccessibleName('模型：用 agent 自己的默认');
        await expect(derive.getByTestId('derive-agent-section').getByRole('button', { name: /agent 与模型/ })).toContainText('用 agent 自己的默认');
      }
      const start = derive.getByRole('button', { name: '开始', exact: true });
      // 2026-12-03 起预选上次用的工作目录（这条任务已经在 workspace 里开过会话），可以直接开始；本用例只看不点。
      await expect(derive.getByRole('radiogroup', { name: '选择工作目录' }).locator('[role="radio"][aria-checked="true"]')).toHaveCount(1);
      await expect(start).toBeEnabled();
      const startBox = await start.boundingBox();
      expect(startBox!.y + startBox!.height).toBeLessThanOrEqual(844);
      if (touch) {
        expect(startBox!.height).toBeGreaterThanOrEqual(44);
        expect((await deriveAgent.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        expect((await deriveModel.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      }
      await expect.poll(() => derive.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await page.screenshot({ path: testInfo.outputPath(`derive-${width}.png`) });
      await deriveModel.click();
      const derivePicker = page.getByRole('dialog', { name: '选择模型' });
      await derivePicker.getByRole('combobox').fill('m2');
      await derivePicker.getByRole('option', { name: /m2/ }).click();
      await expect(deriveModel).toHaveAccessibleName(/m2/);
      await deriveModel.click();
      await derivePicker.getByRole('combobox').press('Escape');
      await expect(derivePicker).toBeHidden();
      await expect(derive).toBeVisible();
      await expect(deriveModel).toHaveAccessibleName(/m2/);
      await expect(deriveModel).toBeFocused();
      await derive.getByRole('button', { name: '取消', exact: true }).click();
      await expect(derive).toBeHidden();
      await page.goto(`/#/p/${project.id}/focus/${session.id}`);
      await openDocumentNewMenu(page, page.getByTestId('session-document-tabs'), { touch: width < 640, compact: width < 640 });
      await page.getByTestId('session-tab-new-session').click();
      const dialog = page.getByTestId('session-tab-create');
      const confirm = dialog.getByTestId('session-tab-create-confirm');
      await expect(dialog).toBeVisible();
      await expect(confirm).toBeEnabled();
      await expect(dialog.getByTestId('session-tab-create-review')).toContainText('启动配置验证');
      await expect(dialog.getByTestId('session-tab-create-review')).toContainText('用 Agent 自己的默认');
      if (width < 768) {
        const disclosure = dialog.getByRole('button', { name: /运行配置/ });
        await expect(disclosure).toHaveAttribute('aria-expanded', 'true');
        await disclosure.click();
        await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
        await expect(disclosure).toContainText('用 Agent 自己的默认');
        await disclosure.click();
        await expect(disclosure).toHaveAttribute('aria-expanded', 'true');
      }
      await expect.poll(() => dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      const box = await confirm.boundingBox();
      expect(box!.y + box!.height).toBeLessThanOrEqual(844);
      if (touch) {
        expect(box!.height).toBeGreaterThanOrEqual(44);
        for (const label of ['任务', 'Agent', '机器', '工作位置']) {
          const control = dialog.getByRole('combobox', { name: label, exact: true });
          expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        }
      }
      await page.screenshot({ path: testInfo.outputPath(`launch-${width}.png`) });
      const model = dialog.getByRole('button', { name: /^模型：/ });
      await model.click();
      const picker = page.getByRole('dialog', { name: '选择模型' });
      await picker.getByRole('combobox').fill('m2');
      await picker.getByRole('option', { name: /m2/ }).click();
      await expect(model).toHaveAccessibleName(/m2/);
      await expect(model).toBeFocused();
      await model.click();
      await picker.getByRole('combobox').press('Escape');
      await expect(picker).toBeHidden();
      await expect(dialog).toBeVisible();
      await expect(model).toHaveAccessibleName(/m2/);
      await expect(model).toBeFocused();
      expect(writes).toBe(0);
      expect(derives).toBe(0);
    } finally {
      await context.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
