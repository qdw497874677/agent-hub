import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { expectDraft } from './composer-draft.ts';

test.afterAll(() => stopFakeWorker());
const shots = process.env['E2E_SCREENSHOTS'];

async function seed(page: Page, baseURL: string, dir: string) {
  await loginByApi(page);
  const workerId = await ensureFakeWorker(page, baseURL);
  const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')!.value;
  const headers = { origin: baseURL, 'x-hub-csrf': csrf };
  const post = async (url: string, data: object) => {
    const response = await page.request.post(url, { data, headers });
    expect(response.ok(), await response.text()).toBe(true);
    return response.json();
  };
  writeFileSync(join(dir, 'README.md'), '# demo\n');
  const project = await post('/api/projects', { name: `快捷键 ${Date.now()}`, rootPath: dir, workerId }) as { id: string };
  const task = await post('/api/tasks', { projectId: project.id, title: '快捷键' }) as { id: string };
  const session = await post('/api/sessions/derive', { taskId: task.id, agentId: FAKE_AGENT_ID, model: '' }) as { id: string };
  return { project, session };
}

test.describe('键盘与焦点 1280px', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('登录页直接能输入邮箱', async ({ browser, baseURL }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.goto(baseURL!);
    await expect(page.locator('#auth-email')).toBeFocused();
    await context.close();
  });

  test('进入会话光标在输入框；⌘/Ctrl+D 开关改动；⌘/Ctrl+Shift+M 打开模型选择器；可选 Enter 发送', async ({ page, baseURL }) => {
    const dir = mkdtempSync(join(tmpdir(), 'e2e-keys-'));
    try {
      const { project, session } = await seed(page, baseURL!, dir);
      await page.goto(`/#/p/${project.id}/focus/${session.id}`);
      const draft = page.getByLabel('发送消息');
      await expect(draft).toBeFocused();
      await page.keyboard.type('先写着');
      // ⌘/Ctrl+D：改动 ↔ 对话，草稿不动
      await page.keyboard.press('ControlOrMeta+d');
      await expect(page.getByTestId('session-tab-changes')).toHaveAttribute('aria-pressed', 'true');
      if (shots) await page.screenshot({ path: `${shots}/keys-changes-1280.png` });
      await page.keyboard.press('ControlOrMeta+d');
      await expect(page.getByTestId('session-tab-changes')).toHaveAttribute('aria-pressed', 'false');
      await expectDraft(draft, '先写着');
      // ⌘/Ctrl+Shift+M：模型选择器，搜索框拿到焦点；Esc 回到选择器按钮
      await draft.click();
      await page.keyboard.press('ControlOrMeta+Shift+m');
      const picker = page.getByTestId('session-model-picker');
      await expect(picker).toBeVisible();
      await expect(picker.getByRole('combobox')).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(picker).toBeHidden();
      await expect(page.getByTestId('session-model-trigger')).toBeFocused();
      // 默认：Enter 换行，不发送
      await draft.click();
      const before = await page.getByTestId('msg-user').count();
      await page.keyboard.press('End');
      await page.keyboard.press('Enter');
      await page.keyboard.type('第二行');
      await page.waitForTimeout(300);
      expect(await page.getByTestId('msg-user').count()).toBe(before);
      await expectDraft(draft, /^先写着\n+第二行$/);
      // 设成 Enter 发送：Shift+Enter 换行，Enter 发
      const me = (await (await page.request.get('/api/auth/state')).json()) as { user: { id: string } };
      await page.evaluate((id) => localStorage.setItem(`agent-hub.display.${id}`, JSON.stringify({ sendKey: 'enter' })), me.user.id);
      await page.reload();
      await expect(draft).toBeFocused();
      await page.keyboard.press('ControlOrMeta+End');
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.type('第三行');
      expect(await page.getByTestId('msg-user').count()).toBe(before);
      await page.keyboard.press('Enter');
      await expect.poll(() => page.getByTestId('msg-user').count()).toBe(before + 1);
      await expect(page.getByTestId('msg-user').last()).toContainText('第三行');
      await expectDraft(draft, '');
      await page.evaluate((id) => localStorage.removeItem(`agent-hub.display.${id}`), me.user.id);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test.describe('键盘与焦点 390px 触屏', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('触屏进入会话不抢焦点（不弹键盘）', async ({ page, baseURL }) => {
    const dir = mkdtempSync(join(tmpdir(), 'e2e-keys-m-'));
    try {
      const { project, session } = await seed(page, baseURL!, dir);
      await page.goto(`/#/p/${project.id}/focus/${session.id}`);
      const draft = page.getByLabel('发送消息');
      await expect(draft).toBeVisible();
      await page.waitForTimeout(500);
      await expect(draft).not.toBeFocused();
      if (shots) await page.screenshot({ path: `${shots}/keys-open-390.png` });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
