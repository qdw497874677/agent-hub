import { expect, test, type Locator } from '@playwright/test';
import { loginByApi } from './login.ts';

for (const mode of [
  { width: 320, touch: true, colorScheme: 'dark' as const },
  { width: 390, touch: true, colorScheme: 'light' as const },
  { width: 768, touch: true, colorScheme: 'dark' as const },
  { width: 1280, touch: false, colorScheme: 'light' as const }
]) {
  test.describe(`设置详情 ${mode.width}px`, () => {
    test.use({ viewport: { width: mode.width, height: 844 }, hasTouch: mode.touch, isMobile: mode.touch, colorScheme: mode.colorScheme });
    test('主题、令牌和供应商表单保持可用且不横向溢出', async ({ page }, testInfo) => {
      await loginByApi(page);
      const checkWidth = async () => {
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
        const scroll = page.getByTestId('settings-scroll');
        expect(await scroll.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      };
      const touchSize = async (control: Locator) => {
        if (!mode.touch) return;
        const box = await control.boundingBox();
        expect(box).not.toBeNull();
        expect(box!.width).toBeGreaterThanOrEqual(44);
        expect(box!.height).toBeGreaterThanOrEqual(44);
      };

      await page.goto('/#/settings/personal/theme');
      const theme = page.getByTestId('theme-switch');
      await expect(theme).toBeVisible();
      await touchSize(theme.getByRole('radio', { name: '跟随系统' }));
      await checkWidth();
      await page.screenshot({ path: testInfo.outputPath(`theme-${mode.width}.png`) });

      await page.goto('/#/settings/personal/tokens');
      await expect(page.getByTestId('token-name')).toBeVisible();
      await touchSize(page.getByTestId('token-name'));
      await touchSize(page.getByTestId('token-create'));
      await checkWidth();
      await page.screenshot({ path: testInfo.outputPath(`tokens-${mode.width}.png`) });

      await page.goto('/#/settings/providers');
      await page.getByRole('button', { name: '添加模型提供商' }).click();
      await expect(page.getByLabel('Base URL')).toBeVisible();
      await expect(page.getByLabel(/^API Key/)).toHaveAttribute('type', 'password');
      await touchSize(page.getByLabel('Base URL'));
      await touchSize(page.getByRole('button', { name: '拉取模型' }));
      await checkWidth();
      await page.screenshot({ path: testInfo.outputPath(`provider-${mode.width}.png`) });
    });
  });
}
