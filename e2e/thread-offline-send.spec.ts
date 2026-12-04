import { mkdtempSync, rmSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';

test.afterAll(() => stopFakeWorker());

async function draft(page: Page, baseURL: string, dir: string) {
  await loginByApi(page);
  const workerId = await ensureFakeWorker(page, baseURL, 'opencode');
  const csrf = (await page.context().cookies()).find(c => c.name === 'hub_csrf')!.value;
  const headers = { origin: baseURL, 'x-hub-csrf': csrf };
  const post = async (url: string, data: object) => { const response = await page.request.post(url, { headers, data }); expect(response.ok()).toBeTruthy(); return response.json(); };
  const project = await post('/api/projects', { name: `offline ${Date.now()}`, rootPath: dir, workerId }) as { id: string };
  const workspace = await post(`/api/projects/${project.id}/workspaces`, { workerId, kind: 'long_lived', mode: 'link', path: dir }) as { id: string };
  await page.goto(`/#/p/${project.id}/list`);
  await page.getByTestId('project-sidebar').filter({ visible: true }).getByRole('button', { name: '新对话', exact: true }).click();
  await page.getByRole('textbox', { name: '消息', exact: true }).fill('冻结的首条');
  await page.getByLabel('工作目录').selectOption(workspace.id);
  await page.getByLabel('Agent').selectOption('opencode');
  await page.getByRole('button', { name: /模型/ }).last().click();
  await page.getByRole('option', { name: /fake\/m2/ }).first().click();
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
  await expect(page.locator('main [role=status]')).toHaveText('已保存', { timeout: 15000 });
}

test('离线点击冻结，撤回后不发送；仅编辑重连不启动', async ({ page, context, baseURL }) => {
  test.setTimeout(90_000);
  const dir = mkdtempSync('/tmp/opencode/thread-offline-');
  try {
    await draft(page, baseURL!, dir);
    const launches: string[] = [];
    page.on('request', r => { if (r.method() === 'POST' && r.url().endsWith('/api/threads/launch')) launches.push(r.url()); });
    await context.setOffline(true);
    await page.getByRole('textbox', { name: '消息', exact: true }).fill('离线修改');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.getByText('待联网发送')).toBeVisible();
    await expect(page.getByRole('textbox', { name: '消息', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: '撤回' }).click();
    await expect(page.getByRole('textbox', { name: '消息', exact: true })).toBeEnabled();
    await context.setOffline(false);
    await expect(page.locator('main [role=status]')).toHaveText('已保存', { timeout: 15000 });
    expect(launches).toEqual([]);
  } finally { await context.setOffline(false); rmSync(dir, { recursive: true, force: true }); }
});

test('离线首发重连仅提交冻结内容；回执丢失后只读核对', async ({ page, context, baseURL }) => {
  test.setTimeout(90_000);
  const dir = mkdtempSync('/tmp/opencode/thread-offline-');
  try {
    await draft(page, baseURL!, dir);
    const attempts: { text: string; commandId: string }[] = [];
    await page.route('**/api/threads/launch', async route => { attempts.push(route.request().postDataJSON()); await route.abort('failed'); });
    await context.setOffline(true);
    await page.getByRole('textbox', { name: '消息', exact: true }).fill('冻结的离线内容');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.getByText('待联网发送')).toBeVisible();
    await context.setOffline(false);
    await expect(page.getByText('首发结果未知，请核对结果；不要重复发送。')).toBeVisible({ timeout: 15000 });
    expect(attempts).toHaveLength(1);
    expect(attempts[0].text).toBe('冻结的离线内容');
    await page.reload();
    await page.getByRole('button', { name: '核对首发结果' }).click();
    await expect(page.getByText('尚未查到首发结果，请稍后再次核对；不会自动重发。')).toBeVisible();
    expect(attempts).toHaveLength(1);
    await expect(page.getByRole('button', { name: '撤回' })).toHaveCount(0);
  } finally { await context.setOffline(false); rmSync(dir, { recursive: true, force: true }); }
});

test('离开草稿后重连处理冻结内容，不跳转且不发送另存草稿', async ({ page, context, baseURL }) => {
  test.setTimeout(90_000);
  const dir = mkdtempSync('/tmp/opencode/thread-offline-');
  try {
    await draft(page, baseURL!, dir);
    const attempts: { text: string }[] = [];
    await page.route('**/api/threads/launch', async route => { attempts.push(route.request().postDataJSON()); await route.abort('failed'); });
    await context.setOffline(true);
    await page.getByRole('textbox', { name: '消息', exact: true }).fill('后台冻结首条');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.getByText('待联网发送')).toBeVisible();
    await page.getByRole('button', { name: '另存新草稿' }).click();
    const editor = page.getByRole('textbox', { name: '消息', exact: true });
    await expect(editor).toBeEnabled();
    await editor.fill('另一份编辑');
    const hash = await page.evaluate(() => location.hash);
    await context.setOffline(false);
    await expect.poll(() => attempts.length, { timeout: 15000 }).toBe(1);
    expect(attempts[0].text).toBe('后台冻结首条');
    expect(await page.evaluate(() => location.hash)).toBe(hash);
    await expect(editor).toHaveValue('另一份编辑');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect.poll(() => attempts.length).toBe(1);
  } finally { await context.setOffline(false); rmSync(dir, { recursive: true, force: true }); }
});
