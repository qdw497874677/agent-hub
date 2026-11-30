import { expect, type Locator, type Page } from '@playwright/test';

export async function showSessionOptions(scope: Page | Locator): Promise<void> {
  const trigger = scope.getByTestId('session-options-trigger');
  await expect(trigger).toBeVisible();
  if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.click();
}

export async function hideSessionOptions(scope: Page | Locator): Promise<void> {
  const trigger = scope.getByTestId('session-options-trigger');
  if (await trigger.getAttribute('aria-expanded') === 'true') await trigger.click();
}

export async function showSessionAgent(page: Page, agent: string): Promise<Locator> {
  const picker = page.getByTestId('session-model-trigger');
  const dialog = page.getByRole('dialog', { name: '选择 Agent 与模型' });
  if (await picker.getAttribute('aria-expanded') !== 'true') await picker.click();
  const scope = dialog.getByRole('group', { name: '浏览 Agent' }).getByRole('button', {
    name: new RegExp(`^${RegExp.escape(agent)}(?: · .+)?$`)
  });
  await scope.click();
  await expect(scope).toHaveAttribute('aria-pressed', 'true');
  return dialog;
}
