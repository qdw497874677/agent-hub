import { expect, test, type Locator } from '@playwright/test';
import { loginByApi } from './login.ts';

async function target44(locator: Locator) {
  const bounds = await locator.boundingBox();
  expect(bounds).not.toBeNull();
  expect(bounds!.width).toBeGreaterThanOrEqual(44);
  expect(bounds!.height).toBeGreaterThanOrEqual(44);
  return bounds!;
}

const longTeam = '这是一段用来验收设置目录自动换行的长团队名称'.repeat(4);

for (const width of [320, 390, 768, 1280]) {
  const touch = width < 1024;
  const directoryOnly = width < 768;
  test.describe(`导航到设置 ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: touch, colorScheme: width === 390 || width === 768 ? 'dark' : 'light', reducedMotion: 'reduce' });

    test('经菜单和设置目录进入会话显示，返回目录后 Esc 恢复持久入口', async ({ page }, testInfo) => {
      const activate = (item: Locator) => touch ? item.tap() : item.click();
      await loginByApi(page);
      if (width === 320) {
        await page.emulateMedia({ contrast: 'more' });
        await page.route('**/api/team', async (route) => {
          const response = await route.fetch();
          await route.fulfill({ response, json: { ...await response.json(), name: longTeam } });
        });
      }
      await page.goto('/#/home');
      const trigger = page.getByTestId(touch ? 'global-menu-button' : 'shell-more');
      await expect(trigger).toBeVisible();
      if (touch) await target44(trigger);
      await activate(trigger);
      const panel = page.getByRole('dialog', { name: '全局菜单' });
      const settings = panel.getByRole('button', { name: '设置', exact: true });
      const moreNav = panel.getByRole('navigation', { name: '更多功能' });
      await expect(settings).toBeVisible();
      await expect(moreNav.getByTestId('menu-access')).toHaveAttribute('href', '#/access');
      if (touch) {
        await target44(settings);
        await target44(moreNav.getByTestId('menu-access'));
        await target44(panel.getByRole('button', { name: '关闭' }));
      }
      expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`more-${width}.png`), animations: 'disabled' });
      await activate(settings);
      const surface = page.getByRole('dialog', { name: '设置', exact: true });
      const directory = surface.getByRole('navigation', { name: '设置分类' });
      await expect(panel).toHaveCount(0);
      await expect(directory).toBeVisible();
      const display = directory.getByRole('link', { name: '会话显示', exact: true });
      await expect(display).toHaveAttribute('href', '#/settings/personal/display');
      if (touch) await target44(display);
      if (width === 320) {
        const note = directory.getByText(longTeam, { exact: true });
        await expect(note).toBeVisible();
        expect(await note.evaluate((element) => {
          const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight);
          return element.clientHeight > lineHeight && element.scrollWidth <= element.clientWidth + 1;
        })).toBe(true);
      }
      await page.screenshot({ path: testInfo.outputPath(`directory-${width}.png`), animations: 'disabled' });
      if (!touch) {
        const [tab] = await Promise.all([page.context().waitForEvent('page'), display.click({ modifiers: ['ControlOrMeta'] })]);
        try {
          await expect(tab).toHaveURL(/#\/settings\/personal\/display$/);
          await expect(page).toHaveURL(/#\/settings$/);
        } finally {
          await tab.close();
        }
      }
      await activate(display);
      const detail = page.getByRole('dialog', { name: '会话显示', exact: true });
      await expect(detail.getByRole('switch', { name: '紧凑' })).toBeVisible();
      await expect(detail.getByTestId('settings-scroll')).toBeFocused();
      if (directoryOnly) await expect(detail.getByRole('navigation', { name: '设置分类' })).toHaveCount(0);
      else await expect(detail.getByRole('link', { name: '会话显示', exact: true })).toHaveAttribute('aria-current', 'page');
      const back = detail.getByRole('button', { name: '返回设置目录' });
      if (directoryOnly) {
        const backBounds = await target44(back);
        const exitBounds = await target44(detail.getByRole('button', { name: '返回应用' }));
        const heading = await detail.getByRole('heading', { name: '会话显示', exact: true }).boundingBox();
        expect(heading).not.toBeNull();
        expect(backBounds.x + backBounds.width).toBeLessThanOrEqual(heading!.x);
        expect(heading!.x + heading!.width).toBeLessThanOrEqual(exitBounds.x);
      }
      expect(await detail.evaluate((element) => element.scrollWidth <= element.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`detail-${width}.png`), animations: 'disabled' });
      for (const key of ['Tab', 'Shift+Tab', 'Shift+Tab']) {
        await page.keyboard.press(key);
        expect(await detail.evaluate((element) => element.contains(document.activeElement))).toBe(true);
      }
      if (directoryOnly) await activate(back);
      else await page.goBack();
      await expect(directory).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(surface).toHaveCount(0);
      await expect(page).toHaveURL(/#\/home$/);
      await expect(trigger).toBeFocused();
    });
  });
}
