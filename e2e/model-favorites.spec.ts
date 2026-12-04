import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { loginByApi, openRegistration, verifyByApi } from './login.ts';
import { ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { showSessionOptions } from './session-composer-controls.ts';

test.afterAll(() => stopFakeWorker());

test('收藏跨桌面和手机同步、账号隔离，移除或撤权不触发模型写入', async ({ browser, baseURL }, testInfo) => {
  test.setTimeout(120_000);
  const screenshotFile = async (page: Page, name: string) => {
    const path = testInfo.outputPath(`${name}.png`);
    await page.screenshot({ path });
    return path;
  };
  const desktop = await browser.newContext({ baseURL, viewport: { width: 1280, height: 844 } });
  const mobile = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const other = await browser.newContext({ baseURL });
  const a = await desktop.newPage(), b = await mobile.newPage();
  const dir = mkdtempSync(join('/tmp/opencode', 'model-favorites-'));
  try {
    await loginByApi(a);
    await loginByApi(b);
    const csrf = (await desktop.cookies()).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
    const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
    const workerId = await ensureFakeWorker(a, baseURL!);
    const project = await (await a.request.post('/api/projects', { headers, data: { name: `收藏 ${Date.now()}`, rootPath: dir, workerId } })).json() as { id: string };
    const task = await (await a.request.post('/api/tasks', { headers, data: { projectId: project.id, title: '收藏模型' } })).json() as { id: string };
    const created = await a.request.post('/api/sessions/derive', { headers, data: { taskId: task.id, agentId: 'fakeacp', model: '' } });
    expect(created.ok()).toBeTruthy();
    const session = await created.json() as { id: string };
    const writes: string[] = [];
    let includeB = true;
    const prepare = async (page: Page) => {
      page.on('request', (request) => {
        const path = new URL(request.url()).pathname;
        if (request.method() !== 'GET' && /\/api\/sessions\/(derive|[^/]+\/(options|prompt|agent-handoff))$/.test(path)) writes.push(path);
      });
      const inject = (s: any) => ({ ...s, agentId: 'opencode', model: 'local/a', options: { ...s.options, model: 'local/a' }, optionSpec: [{ id: 'model', label: '模型', category: 'model', kind: 'select', current: 'local/a', choices: ['local/a', ...(includeB ? ['local/b'] : [])].map((value) => ({ kind: 'value', value: { value, label: value } })) }] });
      await page.route(`**/api/projects/${project.id}/canvas`, async (route) => {
        const response = await route.fetch(); const body = await response.json();
        body.sessions = body.sessions.map((s: any) => s.id === session.id ? inject(s) : s);
        await route.fulfill({ response, json: body });
      });
      await page.route(new RegExp(`/api/sessions/${session.id}$`), async (route) => {
        const response = await route.fetch(); await route.fulfill({ response, json: inject(await response.json()) });
      });
      await page.goto(`/#/p/${project.id}/focus/${session.id}`);
      if (page === b) await showSessionOptions(page);
      await page.getByTestId('session-model-trigger').click();
      await expect(page.getByRole('dialog', { name: '选择 Agent 与模型' })).toBeVisible();
    };
    await prepare(a);
    const dialogA = a.getByRole('dialog', { name: '选择 Agent 与模型' });
    const star = dialogA.getByRole('button', { name: /收藏 .*local\/b/ });
    await expect(star).toBeEnabled();
    const box = await star.boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(44); expect(box!.height).toBeGreaterThanOrEqual(44);
    await star.click();
    await expect(star).toHaveAttribute('aria-pressed', 'true');
    await expect(dialogA).toBeVisible();
    await dialogA.getByRole('button', { name: '收藏模型', exact: true }).click();
    await expect(dialogA.getByRole('button', { name: /取消收藏 .*local\/b/ })).toBeVisible();
    await testInfo.attach('favorites-1280', { path: await screenshotFile(a, 'favorites-1280'), contentType: 'image/png' });
    await prepare(b);
    const dialogB = b.getByRole('dialog', { name: '选择 Agent 与模型' });
    await dialogB.getByRole('button', { name: '收藏模型', exact: true }).click();
    await expect(dialogB.getByText('local/b', { exact: true })).toBeVisible();
    await expect(dialogB.getByRole('button', { name: /取消收藏 .*local\/b/ })).toHaveAttribute('aria-pressed', 'true');
    await testInfo.attach('favorites-390', { path: await screenshotFile(b, 'favorites-390'), contentType: 'image/png' });
    await openRegistration(baseURL);
    const email = `favorite-${Date.now()}@example.com`;
    const password = 'favorite password 123';
    expect((await other.request.post('/api/auth/register', { data: { email, password } })).ok()).toBeTruthy();
    await verifyByApi(other.request, email);
    expect((await other.request.post('/api/auth/login', { data: { email, password } })).ok()).toBeTruthy();
    expect((await (await other.request.get('/api/me/model-favorites')).json()).favorites).toEqual([]);
    await dialogB.getByRole('button', { name: /取消收藏 .*local\/b/ }).click();
    await expect(dialogB.getByText('local/b', { exact: true })).toHaveCount(0);
    await expect(dialogB.getByRole('combobox')).toBeFocused();
    expect(writes).toEqual([]);
    await dialogB.getByRole('button', { name: /会话 Agent/ }).click();
    await dialogB.getByRole('button', { name: /收藏 .*local\/b/ }).click();
    await expect(dialogB.getByRole('button', { name: /取消收藏 .*local\/b/ })).toBeEnabled();
    includeB = false;
    await a.reload();
    await a.getByTestId('session-model-trigger').click();
    await a.getByRole('dialog', { name: '选择 Agent 与模型' }).getByRole('button', { name: '收藏模型', exact: true }).click();
    await expect(a.getByRole('dialog', { name: '选择 Agent 与模型' }).getByText('local/b', { exact: true })).toHaveCount(0);
    expect(writes).toEqual([]);
  } finally {
    await desktop.close(); await mobile.close(); await other.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
