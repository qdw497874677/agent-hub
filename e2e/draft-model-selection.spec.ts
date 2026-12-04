import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';

test('草稿首句只冻结明确选定的 OpenCode 模型', async ({ page, baseURL }) => {
  const dir = mkdtempSync(join(tmpdir(), 'draft-model-'));
  try {
    await loginByApi(page);
    const workerId = await ensureFakeWorker(page, baseURL!, 'opencode');
    const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')!.value;
    const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
    const post = async (url: string, data: object) => {
      const response = await page.request.post(url, { data, headers });
      expect(response.ok(), await response.text()).toBe(true);
      return response.json();
    };
    const project = await post('/api/projects', { name: `模型草稿 ${Date.now()}`, rootPath: dir, workerId }) as { id: string };
    const previous = await post('/api/tasks', { projectId: project.id, title: '原任务' }) as { id: string };
    await post('/api/sessions/derive', { taskId: previous.id, agentId: 'opencode', model: '' });
    await post('/api/tasks', { projectId: project.id, title: '新任务' });
    await page.goto(`/#/p/${project.id}/list`);
    await page.getByRole('button', { name: '开始会话：新任务' }).click();
    const draft = page.getByTestId('draft-session');
    await draft.getByTestId('draft-change').click();
    const options = draft.getByTestId('draft-launch-options');
    if (!(await options.locator('#derive-agent').isVisible())) await options.getByTestId('derive-agent-section').getByRole('button', { name: /agent 与模型/ }).click();
    await options.locator('#derive-agent').selectOption('opencode');
    await draft.getByTestId('draft-input').fill('首句');
    await expect(draft.getByTestId('draft-send')).toBeEnabled();
    const bodies: Array<{ firstPrompt: { modelSelection?: { agentId: string; model: string } } }> = [];
    await page.route('**/api/sessions/derive', async (route) => {
      bodies.push(route.request().postDataJSON());
      await route.fulfill({ status: 503, json: { error: { code: 'unavailable', message: '测试中断' } } });
    });
    await draft.getByTestId('draft-send').click();
    await expect(draft.getByTestId('draft-status')).toHaveText('测试中断');
    expect(bodies[0]!.firstPrompt.modelSelection).toBeUndefined();
    await options.locator('#derive-model').click();
    await page.getByRole('option', { name: /fake\/m2/ }).first().click();
    await draft.getByTestId('draft-send').click();
    await expect.poll(() => bodies.length).toBe(2);
    expect(bodies[1]!.firstPrompt.modelSelection).toEqual({ agentId: 'opencode', model: 'fake/m2' });
  } finally {
    stopFakeWorker();
    rmSync(dir, { recursive: true, force: true });
  }
});
