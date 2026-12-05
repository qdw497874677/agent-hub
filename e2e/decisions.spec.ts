import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { openSessionTool } from './session-tools.ts';

test.afterAll(() => stopFakeWorker());
const shots = process.env['E2E_SCREENSHOTS'];

async function seed(page: Page, baseURL: string, dir: string, name: string) {
  await loginByApi(page);
  const workerId = await ensureFakeWorker(page, baseURL);
  const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')!.value;
  const headers = { origin: baseURL, 'x-hub-csrf': csrf };
  const post = async (url: string, data: object) => {
    const response = await page.request.post(url, { data, headers });
    expect(response.ok(), await response.text()).toBe(true);
    return response.json();
  };
  const project = await post('/api/projects', { name: `${name} ${Date.now()}`, rootPath: dir, workerId }) as { id: string };
  const task = await post('/api/tasks', { projectId: project.id, title: '上一件事' }) as { id: string };
  const session = await post('/api/sessions/derive', { taskId: task.id, agentId: FAKE_AGENT_ID, model: '' }) as { id: string; workspaceId: string | null };
  return { project, task, session, post, workerId };
}

// 2026-12-03 决定：开始会话预选上次用的工作目录（workspaces.md §9.3）。
for (const width of [1280, 390]) {
  test.describe(`决定 ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: width < 600, isMobile: width < 600 });

    test('开始会话：预选上次用的工作目录，可直接开始', async ({ page, baseURL }) => {
      const dir = mkdtempSync(join(tmpdir(), 'e2e-decide-ws-'));
      try {
        const { project, session, post } = await seed(page, baseURL!, dir, `预选目录 ${width}`);
        expect(session.workspaceId).toBeTruthy();
        const next = await post('/api/tasks', { projectId: project.id, title: '下一件事' }) as { id: string };
        // 设计 04 后侧栏入口默认进草稿会话页（draft-session.spec 覆盖预选）；这里用迁移开关测弹框。
        await page.addInitScript(() => localStorage.setItem('agent-hub.launchDialog', '1'));
        await page.goto(`/#/p/${project.id}/canvas`);
        if (width < 600) {
          await page.getByRole('button', { name: '打开侧栏' }).click();
          await page.getByTestId('nav-sheet').getByRole('button', { name: '为下一件事开始会话' }).click();
        } else {
          await page.getByTestId('project-sidebar').filter({ visible: true }).getByRole('button', { name: '为下一件事开始会话' }).click();
        }
        const dialog = page.getByRole('dialog', { name: '开始会话' });
        await expect(dialog).toBeVisible();
        if (!(await dialog.locator('#derive-agent').isVisible())) await dialog.getByTestId('derive-agent-section').getByRole('button', { name: /agent 与模型/ }).click();
        await dialog.locator('#derive-agent').selectOption(FAKE_AGENT_ID);
        const picked = dialog.locator('[role="radio"][aria-checked="true"]').filter({ hasText: /持久|临时/ });
        await expect(picked).toHaveCount(1);
        await expect(dialog.getByText('先选一个工作目录')).toHaveCount(0);
        const start = dialog.getByRole('button', { name: '开始', exact: true });
        await expect(start).toBeEnabled();
        if (shots) await page.screenshot({ path: `${shots}/derive-preselected-${width}.png` });
        await start.click();
        await expect(dialog).toHaveCount(0, { timeout: 60_000 });
        await expect.poll(async () => {
          const canvas = await (await page.request.get(`/api/projects/${project.id}/canvas`)).json() as { sessions: Array<{ taskId: string; workspaceId: string | null }> };
          return canvas.sessions.find((item) => item.taskId === next.id)?.workspaceId ?? null;
        }).toBe(session.workspaceId);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test(`重进会话：${width < 768 ? '手机先看对话' : '宽屏回到上次页签'}`, async ({ page, baseURL }) => {
      const dir = mkdtempSync(join(tmpdir(), 'e2e-decide-reopen-'));
      try {
        const { project, session } = await seed(page, baseURL!, dir, `重进 ${width}`);
        await page.goto(`/#/p/${project.id}/focus/${session.id}`);
        await openSessionTool(page, 'details');
        await page.reload();
        if (width < 768) {
          await expect(page.getByLabel('发送消息')).toBeVisible();
          await expect(page.getByTestId('session-back-to-chat')).toHaveCount(0);
          if (shots) await page.screenshot({ path: `${shots}/reopen-chat-${width}.png` });
        } else {
          await expect(page.getByTestId('session-tool-panel')).toHaveAttribute('data-active-tool', 'details');
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}
