import { expect, type Page } from '@playwright/test';
import { openThreadDetails } from './session-tools.ts';

export async function openDevelopmentServices(page: Page) {
  const panel = page.getByTestId('development-services-panel');
  if (await panel.isVisible()) return panel;
  await (await openThreadDetails(page)).getByRole('button', { name: '打开开发服务工作台' }).click();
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
