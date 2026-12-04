import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';

// 设计 04：任务行「开始会话」直接进草稿会话页，发第一句时才建会话（derive 带 firstPrompt）。
test.afterAll(() => stopFakeWorker());
const shots = process.env['E2E_SCREENSHOTS'];

async function seed(page: Page, baseURL: string, dir: string, name: string, withSession: boolean) {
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
  const session = withSession ? await post('/api/sessions/derive', { taskId: task.id, agentId: FAKE_AGENT_ID, model: '' }) as { id: string; workspaceId: string | null } : null;
  const next = await post('/api/tasks', { projectId: project.id, title: '下一件事' }) as { id: string };
  return { project, session, next };
}

async function pickFakeAgent(page: Page) {
  const options = page.getByTestId('draft-launch-options');
  if (!(await options.locator('#derive-agent').isVisible())) await options.getByTestId('derive-agent-section').getByRole('button', { name: /agent 与模型/ }).click();
  await options.locator('#derive-agent').selectOption(FAKE_AGENT_ID);
}

for (const width of [1280, 390]) {
  test.describe(`草稿会话 ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: width < 600, isMobile: width < 600 });

    test('任务行开始 → 光标在输入框 → 直接发第一句，会话开在上次的目录', async ({ page, baseURL }) => {
      test.setTimeout(180_000);
      const dir = mkdtempSync(join(tmpdir(), 'e2e-draft-'));
      try {
        const { project, session, next } = await seed(page, baseURL!, dir, `草稿 ${width}`, true);
        await page.goto(`/#/p/${project.id}/list`);
        await page.getByRole('button', { name: '开始会话：下一件事' }).click();
        await expect(page).toHaveURL(new RegExp(`/focus/draft/${next.id}$`));
        const draft = page.getByTestId('draft-session');
        await expect(draft.getByTestId('draft-title')).toContainText('新会话 · 下一件事');
        const input = draft.getByTestId('draft-input');
        await expect(input).toBeFocused();
        // 有上次的目录：面板收起，只留一行摘要 + 「改」
        const change = draft.getByTestId('draft-change');
        await expect(change).toHaveAttribute('aria-expanded', 'false');
        await expect(draft.getByTestId('draft-launch-options')).toBeHidden();
        await expect(draft.getByTestId('draft-summary')).toContainText(/在 .+ · .+ ｜ .+/);
        if (width < 600) {
          const box = (await change.boundingBox())!;
          expect(box.height).toBeGreaterThanOrEqual(44);
        }
        await change.click();
        await expect(change).toHaveAttribute('aria-expanded', 'true');
        await pickFakeAgent(page);
        await expect(draft.getByTestId('draft-launch-options').locator('[role="radio"][aria-checked="true"]').filter({ hasText: /持久|临时/ })).toHaveCount(1);
        if (shots) await page.screenshot({ path: `${shots}/draft-options-${width}.png` });
        await change.click();
        await expect(change).toHaveAttribute('aria-expanded', 'false');

        const send = draft.getByTestId('draft-send');
        await expect(send).toBeDisabled();
        await input.fill('第一句：先看看目录');
        await expect(send).toBeEnabled();
        if (shots) await page.screenshot({ path: `${shots}/draft-${width}.png` });

        // derive 失败：留在草稿页，原文还在，原因写出来
        let failOnce = true;
        await page.route('**/api/sessions/derive', async (route) => {
          if (!failOnce) return route.fallback();
          failOnce = false;
          return route.fulfill({ status: 503, json: { error: { code: 'unavailable', message: '机器暂时不可用' } } });
        });
        await input.press('Control+Enter');
        await expect(draft.getByTestId('draft-status')).toHaveText('机器暂时不可用');
        await expect(page).toHaveURL(/\/focus\/draft\//);
        await expect(input).toHaveValue('第一句：先看看目录');
        if (shots) await page.screenshot({ path: `${shots}/draft-failed-${width}.png` });

        await send.click();
        await expect(page).toHaveURL(/\/focus\/(?!draft)[^/]+$/, { timeout: 60_000 });
        const created = await expect.poll(async () => {
          const canvas = await (await page.request.get(`/api/projects/${project.id}/canvas`)).json() as { sessions: Array<{ id: string; taskId: string; workspaceId: string | null }> };
          return canvas.sessions.find((item) => item.taskId === next.id)?.workspaceId ?? null;
        }).toBe(session!.workspaceId);
        void created;
        await expect(page.getByTestId('msg-user').filter({ hasText: '第一句：先看看目录' })).toBeVisible();
        const sessionId = decodeURIComponent(new URL(page.url()).hash.split('/').pop()!);
        const events = await (await page.request.get(`/api/sessions/${sessionId}/events`)).json() as Array<{ event: { kind: string; text?: string } }>;
        expect(events.filter(({ event }) => event.kind === 'prompt').map(({ event }) => event.text)).toEqual(['第一句：先看看目录']);
        if (shots) await page.screenshot({ path: `${shots}/draft-sent-${width}.png` });
        // 草稿页用 replace 换成会话：返回直接回列表
        await page.goBack();
        await expect(page).toHaveURL(new RegExp(`/p/${project.id}/list$`));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test('没有历史目录：面板自动展开，发送灰着并说明原因', async ({ page, baseURL }) => {
      const dir = mkdtempSync(join(tmpdir(), 'e2e-draft-empty-'));
      try {
        const { project, next } = await seed(page, baseURL!, dir, `草稿空 ${width}`, false);
        await page.goto(`/#/p/${project.id}/canvas`);
        if (width < 600) {
          await page.getByRole('button', { name: '打开侧栏' }).click();
          await page.getByTestId('nav-sheet').getByRole('button', { name: '为下一件事开始会话' }).click();
        } else {
          await page.getByTestId('project-sidebar').filter({ visible: true }).getByRole('button', { name: '为下一件事开始会话' }).click();
        }
        await expect(page).toHaveURL(new RegExp(`/focus/draft/${next.id}$`));
        const draft = page.getByTestId('draft-session');
        await expect(draft.getByTestId('draft-change')).toHaveAttribute('aria-expanded', 'true');
        await expect(draft.getByTestId('draft-launch-options')).toBeVisible();
        await draft.getByTestId('draft-input').fill('还没选目录');
        await expect(draft.getByTestId('draft-send')).toBeDisabled();
        await expect(draft.getByTestId('draft-status')).not.toBeEmpty();
        if (shots) await page.screenshot({ path: `${shots}/draft-empty-${width}.png` });
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        expect(overflow).toBeLessThanOrEqual(1);
        // 刷新：草稿路由本身可直达
        await page.reload();
        await expect(draft.getByTestId('draft-input')).toBeFocused();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}

test('⌘/Ctrl+Alt+N 给当前会话的任务开草稿；开关切回旧弹框', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 1280, height: 844 });
  const dir = mkdtempSync(join(tmpdir(), 'e2e-draft-key-'));
  try {
    const { project, session } = await seed(page, baseURL!, dir, '草稿快捷键', true);
    await page.goto(`/#/p/${project.id}/focus/${session!.id}`);
    await expect(page.getByLabel('发送消息')).toBeVisible();
    await page.keyboard.press('Control+Alt+KeyN');
    await expect(page.getByTestId('draft-title')).toContainText('新会话 · 上一件事');
    await page.evaluate(() => localStorage.setItem('agent-hub.launchDialog', '1'));
    await page.goto(`/#/p/${project.id}/list`);
    await page.getByRole('button', { name: '开始会话：下一件事' }).click();
    await expect(page.getByRole('dialog', { name: '开始会话' })).toBeVisible();
    await expect(page).toHaveURL(/\/list$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
