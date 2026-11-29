import { expect, type Page } from '@playwright/test';

export async function openDevelopmentServices(page: Page) {
  const panel = page.getByTestId('development-services-panel');
  if (await panel.isVisible()) return panel;
  const header = page.getByTestId('focus-header');
  await expect(header).toBeVisible();
  const focus = page.locator('[data-focus-view]');
  const direct = header.getByTestId('development-services-trigger');
  const compact = await focus.evaluate((element) => element.getBoundingClientRect().width < 768);
  if (!compact) {
    await direct.click();
  } else {
    await header.getByTestId('session-more-trigger').click();
    await page.getByTestId('session-more-development-services').click();
  }
  await expect(panel).toBeVisible();
  return panel;
}

export async function openLegacyPreview(page: Page) {
  const panel = await openDevelopmentServices(page);
  const legacy = panel.getByTestId('development-services-legacy');
  if (!(await panel.getByTestId('preview-panel').isVisible())) await legacy.getByTestId('development-services-legacy-toggle').click();
  await expect(panel.getByTestId('preview-panel')).toBeVisible();
  return panel;
}
