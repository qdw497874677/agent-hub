import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';

/**
 * #291：项目 / 工作区 / 会话这一持续导航——桌面常驻左栏，手机 / 平板左侧抽屉（不是底部 Sheet）。
 * 核对首页到项目入口、当前项目和选中会话、滚动位置、Esc / 遮罩 / 左滑关闭和焦点归还。
 */
const shots = process.env['E2E_SCREENSHOTS'];
const shot = async (page: Page, name: string) => { if (shots) await page.screenshot({ path: join(shots, name) }); };

test.afterAll(() => stopFakeWorker());

async function seed(page: Page, origin: string, root: string, width: number) {
  await loginByApi(page);
  const workerId = await ensureFakeWorker(page, origin);
  const csrf = (await page.context().cookies(origin)).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
  const post = async <T>(url: string, data: unknown, status = 201): Promise<T> => {
    const response = await page.request.post(url, { headers: { origin, 'x-hub-csrf': csrf }, data });
    expect(response.status(), await response.text()).toBe(status);
    return await response.json() as T;
  };
  const name = `左侧导航 ${width} ${Date.now().toString(36)}`;
  const project = await post<{ id: string }>('/api/projects', { name });
  const path = join(root, 'work');
  mkdirSync(path);
  const workspace = await post<{ id: string }>(`/api/projects/${project.id}/workspaces`, { workerId, mode: 'empty', kind: 'long_lived', path });
  const sessions: string[] = [];
  // 足够多的会话让抽屉需要滚动，才能核对「选中会话滚进视野」
  for (let i = 0; i < 14; i++) {
    const task = await post<{ id: string }>('/api/tasks', { projectId: project.id, title: `导航任务 ${String(i).padStart(2, '0')}` });
    sessions.push((await post<{ id: string }>('/api/sessions/derive', { taskId: task.id, workerId, workspaceId: workspace.id, agentId: FAKE_AGENT_ID, model: '' })).id);
  }
  return { project, name, sessions };
}

async function noHorizontalOverflow(page: Page) {
  const { scroll, inner } = await page.evaluate(() => ({ scroll: document.scrollingElement!.scrollWidth, inner: window.innerWidth }));
  expect(scroll).toBeLessThanOrEqual(inner);
}

test('桌面 1280：项目导航常驻左栏，不弹抽屉', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 1280, height: 844 });
  const root = mkdtempSync(join(tmpdir(), 'nav-drawer-desktop-'));
  try {
    const { project, sessions } = await seed(page, baseURL!, root, 1280);
    const selected = sessions.at(-1)!;
    await page.goto(`/#/p/${project.id}/focus/${selected}`);
    const side = page.getByTestId('project-sidebar');
    await expect(side).toBeVisible();
    const box = (await side.boundingBox())!;
    expect(box.x).toBeLessThan(100);
    expect(box.height).toBeGreaterThan(700);
    await expect(page.getByTestId('nav-sheet')).toHaveCount(0);
    await expect(side.locator(`[data-testid="sidebar-session-row"][data-session-id="${selected}"] [aria-current="page"]`)).toBeVisible();
    await shot(page, '291-desktop-1280.png');
  } finally {
    stopFakeWorker();
    rmSync(root, { recursive: true, force: true });
  }
});

for (const width of [320, 390, 768]) {
  const phone = width < 640;
  test.describe(`左侧抽屉 ${width}px`, () => {
    test.setTimeout(240_000);
    test.use({ viewport: { width, height: width === 320 ? 700 : width === 768 ? 1024 : 844 }, isMobile: phone, hasTouch: phone });

    test('从首页进项目、抽屉从左侧进入、当前项目与选中会话、Esc / 遮罩 / 左滑关闭并还焦点', async ({ page, baseURL }) => {
      const root = mkdtempSync(join(tmpdir(), 'nav-drawer-'));
      try {
        const { project, name, sessions } = await seed(page, baseURL!, root, width);
        const viewport = page.viewportSize()!;
        // 首页到项目的入口
        await page.goto('/#/home');
        if (width < 768) {
          // 手机首页的「项目」入口（≤360 时首页不铺项目行）
          await page.getByTestId('projects-entry').click();
          await page.getByRole('dialog').getByTestId('project-open').filter({ hasText: name }).click();
        } else {
          await page.getByTestId('project-row').filter({ hasText: name }).getByTestId('project-open').click();
        }
        const opener = page.getByRole('button', { name: '打开侧栏' });
        await expect(opener).toBeVisible();
        await opener.click();
        const drawer = page.getByTestId('nav-sheet');
        await expect(drawer).toBeVisible();
        await expect(drawer).toHaveAttribute('role', 'dialog');
        await expect(drawer).toHaveAttribute('aria-modal', 'true');
        await expect(drawer).toHaveAttribute('data-placement', 'left');
        await expect(page.getByTestId('dialog-drawer')).toHaveAttribute('data-settled', 'true');
        const panel = (await page.getByTestId('dialog-drawer').boundingBox())!;
        expect(Math.abs(panel.x)).toBeLessThan(1);
        expect(panel.height).toBeGreaterThanOrEqual(viewport.height - 1);
        expect(panel.width).toBeLessThan(viewport.width);
        expect(panel.width).toBeLessThanOrEqual(360.5);
        await expect(page.getByTestId('dialog-sheet')).toHaveCount(0);
        await expect(drawer.getByRole('combobox', { name: '切换项目' })).toHaveValue(project.id);
        await noHorizontalOverflow(page);
        await shot(page, `291-drawer-${width}.png`);
        // Esc 关闭、焦点还给入口
        await page.keyboard.press('Escape');
        await expect(drawer).toHaveCount(0);
        await expect(opener).toBeFocused();

        // 打开会话：抽屉里选中会话高亮且滚进视野
        const selected = sessions[0]!;
        await page.goto(`/#/p/${project.id}/focus/${selected}`);
        const sessionOpener = page.getByRole('button', { name: '项目与全部会话' });
        await sessionOpener.click();
        await expect(drawer).toBeVisible();
        const current = drawer.locator(`[data-testid="sidebar-session-row"][data-session-id="${selected}"] [aria-current="page"]`);
        await expect(current).toBeVisible();
        await expect(current).toBeInViewport();
        await page.waitForTimeout(350);
        await shot(page, `291-drawer-${width}-session.png`);
        // 点遮罩（抽屉右侧露出的部分）关闭
        await page.getByTestId('dialog-scrim').click({ position: { x: viewport.width - 8, y: Math.round(viewport.height / 2) } });
        await expect(drawer).toHaveCount(0);
        await expect(sessionOpener).toBeFocused();

        // 抽屉里换会话：关抽屉并跳到那条会话
        await sessionOpener.click();
        const other = sessions[1]!;
        await drawer.locator(`[data-testid="sidebar-session-row"][data-session-id="${other}"]`).getByRole('button').first().click();
        await expect(drawer).toHaveCount(0);
        await expect(page).toHaveURL(new RegExp(`/focus/${other}$`));

        // 往左拖右缘收起
        await sessionOpener.click();
        await expect(drawer).toBeVisible();
        await page.waitForTimeout(350);
        const edge = (await page.getByTestId('dialog-drawer-edge').boundingBox())!;
        const y = edge.y + edge.height / 2;
        await page.mouse.move(edge.x + edge.width / 2, y);
        await page.mouse.down();
        for (let k = 1; k <= 10; k++) await page.mouse.move(edge.x + edge.width / 2 - k * 15, y);
        await page.mouse.up();
        await expect(drawer).toHaveCount(0);
      } finally {
        stopFakeWorker();
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
}
