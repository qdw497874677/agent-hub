import { expect, type Locator, type Page } from '@playwright/test';

type Tool = 'files' | 'changes' | 'details';

export async function openThreadDetails(page: Page): Promise<Locator> {
  const trigger = page.getByRole('button', { name: '对话详情', exact: true });
  await expect(trigger).toBeVisible();
  if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.click();
  const panel = page.locator('aside[aria-label="对话详情"]');
  await expect(panel).toBeVisible();
  return panel;
}

export async function openSessionTool(page: Page, tool: Tool) {
  const active = page.getByTestId('session-tool-panel');
  if (await active.isVisible() && await active.getAttribute('data-active-tool') === tool) return;
  const panel = await openThreadDetails(page);
  const labels = { files: '在 Hub 中查看文件', changes: /^查看会话改动/, details: '会话记录与消息' };
  await panel.getByRole('button', { name: labels[tool], exact: true }).click();
  await expect(active).toHaveAttribute('data-active-tool', tool);
  await expect(page.getByTestId('session-back-to-chat')).toBeVisible();
}

export async function backToChat(page: Page) {
  await page.getByTestId('session-back-to-chat').click();
  await expect(page.getByRole('log', { name: '会话记录' })).toBeVisible();
}

/** Open the existing Session inspector, not the Thread summary itself. */
export async function openSessionRecords(page: Page): Promise<Locator> {
  await openSessionTool(page, 'details');
  const records = page.getByRole('complementary', { name: '会话详情', exact: true });
  await expect(records).toBeVisible();
  return records;
}
