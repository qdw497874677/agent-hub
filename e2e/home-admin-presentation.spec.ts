import { expect, test, type Page } from '@playwright/test';
import { TEST_EMAIL, loginByApi } from './login.ts';

const projectName = `前端导航验收 · ${'可顺序朗读的长项目名称'.repeat(5)}`;

async function noPageOverflow(page: Page) {
  const overflow = await page.locator('main').evaluate((main) => ({
    document: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    main: main.scrollWidth - main.clientWidth
  }));
  expect(overflow).toEqual({ document: 0, main: 0 });
}

for (const width of [320, 390, 768, 1280]) {
  const touch = width < 768;
  test.describe(`${width}px 工作台和管理`, () => {
    test.use({
      viewport: { width, height: 844 },
      colorScheme: width === 390 || width === 768 ? 'dark' : 'light',
      isMobile: touch,
      hasTouch: touch
    });
    test('真实 Hub 保留首页项目入口、搜索和管理分页', async ({ page, baseURL }, info) => {
      await loginByApi(page);
      if (width === 320) await page.emulateMedia({ contrast: 'more' });
      const name = `${projectName} ${width}`;
      const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
      const project = await page.request.post('/api/projects', { data: { name }, headers: { origin: baseURL!, 'x-hub-csrf': csrf } });
      expect(project.ok()).toBe(true);
      await page.goto('/#/home');
      const search = page.getByPlaceholder('搜项目、任务或会话');
      await expect(search).toBeVisible();
      const entry = page.getByTestId('projects-entry');
      if (touch) {
        await expect(entry).toBeInViewport();
        expect((await entry.boundingBox())?.height).toBeGreaterThanOrEqual(44);
        expect((await search.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      }
      await page.screenshot({ path: info.outputPath('home.png') });
      await search.fill(name);
      const hit = page.getByTestId('metadata-search-results').getByRole('option').filter({ hasText: name });
      await expect(hit).toBeVisible();
      expect(await hit.getByText(name, { exact: true }).evaluate((text) => text.scrollWidth <= text.clientWidth)).toBe(true);
      await noPageOverflow(page);
      if (width === 320) await page.screenshot({ path: info.outputPath('home-search-long.png') });
      if (touch) {
        await entry.tap();
        const projects = page.getByRole('dialog');
        await expect(projects.getByText(name, { exact: true })).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(entry).toBeFocused();
      }

      await page.goto('/#/admin/overview');
      await expect(page.getByRole('heading', { name: '运营后台' })).toBeVisible();
      await expect(page.getByText('在线机器', { exact: true })).toBeVisible();
      await page.screenshot({ path: info.outputPath('overview.png') });
      const nav = page.getByRole('navigation', { name: '后台分页' });
      const users = nav.getByRole('link', { name: '用户', exact: true });
      await expect(nav).toHaveCSS('flex-direction', touch ? 'row' : 'column');
      await expect(nav).toHaveCSS('overflow-x', 'auto');
      if (touch) expect((await users.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      await expect(users).toHaveAttribute('href', '#/admin/users');
      if (touch) await users.tap(); else await users.click();
      await expect(users).toHaveAttribute('aria-current', 'page');
      expect(await nav.getByRole('link').evaluateAll((links) => links.filter((link) => link.getAttribute('aria-current') === 'page').length)).toBe(1);
      await page.getByRole('textbox', { name: '搜索用户' }).fill(TEST_EMAIL);
      await expect(page.getByTestId('admin-user').filter({ hasText: TEST_EMAIL })).toBeVisible();
      await noPageOverflow(page);
      await page.screenshot({ path: info.outputPath('users.png') });
      const audit = nav.getByRole('link', { name: '审计', exact: true });
      if (touch) await audit.tap();
      else {
        await nav.getByRole('link', { name: '运行时组件' }).focus();
        await page.keyboard.press('Tab');
        await expect(audit).toBeFocused();
        await page.keyboard.press('Enter');
      }
      await expect(page.getByRole('heading', { name: '审计日志' })).toBeVisible();
      await expect(page.getByTestId('audit-entry').first()).toBeVisible();
      await noPageOverflow(page);
      await page.screenshot({ path: info.outputPath('audit.png') });

      await page.goBack();
      await expect(users).toHaveAttribute('aria-current', 'page');
      await nav.getByRole('link', { name: '资产' }).click();
      await expect(page.getByRole('heading', { name: '机器同步' })).toBeVisible();
      await noPageOverflow(page);
      await page.screenshot({ path: info.outputPath('assets.png') });
      await nav.getByRole('link', { name: '运行时组件' }).click();
      await expect(page.getByRole('heading', { name: '组件目录' })).toBeVisible();
      await noPageOverflow(page);
      await page.screenshot({ path: info.outputPath('components.png') });
    });
  });
}
