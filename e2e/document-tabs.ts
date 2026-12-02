import { expect, type Locator, type Page } from '@playwright/test';

/** #289: ＋ stays on the first level at every width; phone widths open it as a touch sheet. */
export async function openDocumentNewMenu(page: Page, host: Locator, { touch = false, compact = false } = {}) {
  const target = host.getByTestId('session-tab-add');
  await expect(target).toBeVisible();
  if (touch) {
    const box = (await target.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
  }
  await target.click();
  const phone = (page.viewportSize()?.width ?? 1280) < 768;
  await expect(page.getByTestId(phone ? 'session-tab-add-sheet' : 'session-tab-add-menu')).toBeVisible();
  void compact;
}
