import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';

/**
 * #289：标签选择器和新建入口的交互层级。
 * - 桌面：「打开的标签」和「＋」都是贴着触发按钮的局部弹层，不占满底边、不压暗工作台。
 * - 手机（320 / 390）：＋ 在第一层，直接打开触控抽屉；不挤压标题、不横向溢出。
 */
const shots = process.env['E2E_SCREENSHOTS'];

async function setup(page: Page, origin: string, root: string, width: number) {
  await loginByApi(page);
  const workerId = await ensureFakeWorker(page, origin);
  const csrf = (await page.context().cookies(origin)).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
  const post = async <T>(url: string, data: unknown, status = 201): Promise<T> => {
    const response = await page.request.post(url, { headers: { origin, 'x-hub-csrf': csrf }, data });
    expect(response.status(), await response.text()).toBe(status);
    return await response.json() as T;
  };
  const project = await post<{ id: string }>('/api/projects', { name: `标签弹层 ${width} ${Date.now()}` });
  const task = await post<{ id: string }>('/api/tasks', { projectId: project.id, title: '标签弹层任务' });
  const path = join(root, 'work');
  mkdirSync(path);
  const workspace = await post<{ id: string }>(`/api/projects/${project.id}/workspaces`, { workerId, mode: 'empty', kind: 'long_lived', path });
  const derive = () => post<{ id: string }>('/api/sessions/derive', { taskId: task.id, workerId, workspaceId: workspace.id, agentId: FAKE_AGENT_ID, model: '' });
  const first = await derive();
  const second = await derive();
  const sessions = async () => ((await (await page.request.get(`/api/projects/${project.id}/canvas`)).json()) as { sessions: unknown[] }).sessions.length;
  return { project, first, second, sessions };
}

async function noHorizontalOverflow(page: Page) {
  const { scroll, inner } = await page.evaluate(() => ({ scroll: document.scrollingElement!.scrollWidth, inner: window.innerWidth }));
  expect(scroll).toBeLessThanOrEqual(inner);
}

async function shot(page: Page, name: string) {
  if (shots) await page.screenshot({ path: join(shots, name) });
}

async function expectAnchored(menu: Locator, trigger: Locator, viewport: number) {
  const m = (await menu.boundingBox())!;
  const t = (await trigger.boundingBox())!;
  expect(m.width).toBeLessThan(Math.min(400, viewport / 2));
  expect(Math.abs(m.y - (t.y + t.height))).toBeLessThan(16);
}

for (const width of [1280, 390, 320]) {
  const phone = width < 768;
  test.describe(`标签弹层 ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, isMobile: phone, hasTouch: phone });

    test('画布窗口：桌面局部弹层、手机第一层新建，Escape / 触控关闭还焦点，不重复建会话', async ({ page, baseURL }) => {
      const root = mkdtempSync(join(tmpdir(), 'session-tab-menus-'));
      try {
        const { project, first, second, sessions } = await setup(page, baseURL!, root, width);
        const before = await sessions();
        await page.goto(`/#/p/${project.id}/canvas`);
        await page.locator(`.react-flow__node-session[data-id="${first.id}"]`).getByRole('button', { name: '在画布中展开' }).click();
        const host = page.getByTestId('canvas-window');
        await expect(host.getByRole('log', { name: '会话记录' })).toBeVisible();
        const trigger = host.getByTestId('session-tab-trigger');
        const add = host.getByTestId('session-tab-add');
        // 第一层就有 ＋（#289：窄屏不再藏进标签选择器）
        await expect(add).toBeVisible();
        await expect(trigger).toBeVisible();
        if (phone) {
          for (const target of [add, trigger]) {
            const box = (await target.boundingBox())!;
            expect(box.width).toBeGreaterThanOrEqual(44);
            expect(box.height).toBeGreaterThanOrEqual(44);
          }
        }
        await noHorizontalOverflow(page);
        // 不挤压标题：至少留得下两三个字
        expect((await host.getByTestId('session-title').boundingBox())!.width).toBeGreaterThanOrEqual(36);
        await shot(page, `289-canvas-${width}-closed.png`);

        await trigger.click();
        const picker = page.getByTestId('session-tab-picker');
        await expect(picker).toBeVisible();
        await expect(picker.locator(`[data-testid="session-tab-open-existing"][data-session-id="${second.id}"]`)).toBeVisible();
        await expect(picker.getByTestId('session-tab-add')).toHaveCount(0);
        if (phone) {
          await expect(page.getByTestId('dialog-sheet')).toBeVisible();
          await page.waitForTimeout(400);
          await shot(page, `289-canvas-${width}-picker.png`);
          // 触控关闭：点遮罩
          await page.getByTestId('dialog-scrim').click({ position: { x: 10, y: 10 } });
          await expect(picker).toHaveCount(0);
          await expect(trigger).toBeFocused();
        } else {
          await expect(page.getByTestId('dialog-scrim')).toHaveCount(0);
          await expectAnchored(picker, trigger, width);
          await shot(page, `289-canvas-${width}-picker.png`);
          await page.keyboard.press('Escape');
          await expect(picker).toHaveCount(0);
          await expect(trigger).toBeFocused();
          await expect(host).toBeVisible();
        }

        await add.click();
        if (phone) {
          const sheet = page.getByTestId('session-tab-add-sheet');
          await expect(sheet).toBeVisible();
          await expect(sheet.getByTestId('session-tab-new-session')).toBeVisible();
          await expect(sheet.getByTestId('session-tab-new-terminal')).toBeVisible();
          await page.waitForTimeout(400);
          await shot(page, `289-canvas-${width}-add.png`);
          await page.keyboard.press('Escape');
          await expect(sheet).toHaveCount(0);
          await expect(add).toBeFocused();
        } else {
          const menu = page.getByTestId('session-tab-add-menu');
          await expect(menu).toBeVisible();
          await expectAnchored(menu, add, width);
          await expect(menu.getByTestId('session-tab-new-session')).toBeFocused();
          await shot(page, `289-canvas-${width}-add.png`);
          await page.keyboard.press('Escape');
          await expect(menu).toHaveCount(0);
          await expect(add).toBeFocused();
        }

        // 从选择器切换到另一会话：标签状态保留，不新建会话
        await trigger.click();
        await page.getByTestId('session-tab-picker').locator(`[data-testid="session-tab-open-existing"][data-session-id="${second.id}"]`).click();
        await expect(host).toHaveAttribute('data-session-id', second.id);
        await expect(trigger).toHaveAccessibleName(/切换标签.*2/);
        expect(await sessions()).toBe(before);
        await noHorizontalOverflow(page);
      } finally {
        stopFakeWorker();
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('专注页：标签与新建入口同样分层', async ({ page, baseURL }) => {
      const root = mkdtempSync(join(tmpdir(), 'session-tab-menus-focus-'));
      try {
        const { project, first, second } = await setup(page, baseURL!, root, width);
        await page.goto(`/#/p/${project.id}/focus/${first.id}`);
        await expect(page.getByTestId('focus-header')).toBeVisible();
        const trigger = page.getByTestId('session-tab-trigger');
        const add = page.getByTestId('session-tab-add');
        await expect(add).toBeVisible();
        await noHorizontalOverflow(page);
        expect((await page.getByTestId('session-title').boundingBox())!.width).toBeGreaterThanOrEqual(36);
        await trigger.click();
        const picker = page.getByTestId('session-tab-picker');
        await expect(picker).toBeVisible();
        if (phone) await expect(page.getByTestId('dialog-sheet')).toBeVisible();
        else { await expect(page.getByTestId('dialog-scrim')).toHaveCount(0); await expectAnchored(picker, trigger, width); }
        await page.waitForTimeout(phone ? 400 : 50);
        await shot(page, `289-focus-${width}-picker.png`);
        await picker.locator(`[data-testid="session-tab-open-existing"][data-session-id="${second.id}"]`).click();
        await expect(page).toHaveURL(new RegExp(`/focus/${second.id}$`));
        await add.click();
        await expect(page.getByTestId(phone ? 'session-tab-add-sheet' : 'session-tab-add-menu')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(add).toBeFocused();
      } finally {
        stopFakeWorker();
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
}
