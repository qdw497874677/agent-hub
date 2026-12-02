import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';

for (const width of [320, 390, 768, 1280]) test(`设置分节、项目范围和删除焦点 ${width}`, async ({ page, baseURL }) => {
  await page.setViewportSize({ width, height: 844 });
  await page.emulateMedia({ colorScheme: width === 320 || width === 1280 ? 'light' : 'dark' });
  await loginByApi(page);
  const root = mkdtempSync(join(tmpdir(), 'bot-settings-'));
  let workerId: string | undefined;
  try {
    workerId = await ensureFakeWorker(page, baseURL!, FAKE_AGENT_ID, { agentArgs: ['--gate-dir', root] });
    const headers = { origin: baseURL!, 'x-hub-csrf': (await page.context().cookies()).find(c => c.name === 'hub_csrf')!.value };
    const p = await page.request.post('/api/projects', { headers, data: { name: `设置 ${width}`, rootPath: root, workerId } });
    expect(p.status()).toBe(201);
    const project = (await p.json()).id as string;
    const b = await page.request.post(`/api/projects/${project}/agents`, { headers, data: { name: `settings${width}`, displayName: '设置成员', agentId: FAKE_AGENT_ID } });
    expect(b.status()).toBe(201);
    const bot = (await b.json()).id as string;
    const writes: string[] = [];
    page.on('request', req => { if (!['GET', 'HEAD'].includes(req.method()) && req.url().includes('/api/')) writes.push(`${req.method()} ${req.url()}`); });
    await page.goto(`/#/bots/${project}/member/${bot}/settings`);
    await expect(page.getByTestId('bot-settings-identity')).toBeVisible();
    expect(writes).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    for (const el of await page.getByTestId('bot-settings').getByRole('button').all()) expect((await el.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: `${process.env.E2E_SHOTS_DIR}/settings-${width}.png`, fullPage: true });
    await page.getByTestId('bot-settings-identity').click();
    await page.getByTestId('bot-display-name').fill('尚未保存');
    await page.getByTestId('bot-settings-back').click();
    await page.getByTestId('bot-settings-shared').click();
    await expect(page.getByRole('link', { name: '打开项目共享记忆' })).toHaveAttribute('href', `#/memory/${encodeURIComponent(`project:${project}`)}`);
    await expect(page.getByRole('link', { name: '查看能力与资产' })).toHaveAttribute('href', '#/assets/catalog');
    await page.getByTestId('bot-settings-back').click();
    await page.getByTestId('bot-settings-identity').click();
    await expect(page.getByTestId('bot-display-name')).toHaveValue('尚未保存');
    expect(writes).toEqual([]);
    await page.getByTestId('bot-settings-back').click();
    await page.getByTestId('bot-settings-grants').click();
    await expect(page.getByTestId('bot-grant-revoke')).toContainText('撤销本项目');
    await page.getByTestId('bot-grant-revoke').click();
    await expect(page.getByTestId('bot-grant-revoke')).toContainText('确认撤销');
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await page.getByTestId('bot-settings-back').click();
    await page.getByTestId('bot-settings-governance').click();
    const deleteButton = page.getByTestId('bot-delete');
    await deleteButton.focus(); await page.keyboard.press('Enter');
    const dialog = page.getByTestId('bot-delete-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('不是撤销本项目授权');
    await expect(dialog).toContainText('未列出全部影响');
    await expect.poll(() => page.evaluate(() => document.activeElement?.closest('[role=dialog]') != null)).toBe(true);
    await expect.poll(async () => (await page.getByTestId('bot-delete-confirm').boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: `${process.env.E2E_SHOTS_DIR}/settings-delete-${width}.png`, fullPage: true });
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(deleteButton).toBeFocused();
    expect(writes).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  } finally { if (workerId) await stopFakeWorker(workerId); rmSync(root, { recursive: true, force: true }); }
});

test('触发概览带当前项目，读取失败不显示空状态', async ({ page, baseURL }) => {
  await loginByApi(page);
  const root = mkdtempSync(join(tmpdir(), 'bot-triggers-'));
  try {
    const headers = { origin: baseURL!, 'x-hub-csrf': (await page.context().cookies()).find(c => c.name === 'hub_csrf')!.value };
    const project = (await (await page.request.post('/api/projects', { headers, data: { name: '规则范围', rootPath: root } })).json()).id as string;
    const bot = (await (await page.request.post(`/api/projects/${project}/agents`, { headers, data: { name: 'triggercheck', agentId: 'pi' } })).json()).id as string;
    let seen = '';
    await page.route(`**/api/bots/${bot}/triggers?*`, route => { seen = new URL(route.request().url()).searchParams.get('projectId') ?? ''; return route.fulfill({ status: 501, json: { error: '不可用' } }); });
    await page.goto(`/#/bots/${project}/member/${bot}/settings`);
    await page.getByTestId('bot-settings-automation').click();
    await page.getByText('触发概览（只读）').click();
    await expect(page.getByTestId('bot-triggers')).not.toContainText('加载中');
    expect(seen).toBe(project);
    await expect(page.getByTestId('bot-triggers-empty')).toHaveCount(0);
    await expect(page.getByTestId('bot-triggers')).not.toBeEmpty();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
