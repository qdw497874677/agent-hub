import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type APIResponse } from '@playwright/test';
import { ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { expectThreadOffer } from './thread-worker-ready.ts';

async function json<T>(response: APIResponse, status = 200): Promise<T> {
  expect(response.status(), `${response.url()} ${await response.text()}`).toBe(status);
  return response.json();
}
test.afterAll(() => stopFakeWorker());

test('permissions refresh preserves draft until revoked and ignores older replies', async ({ page, baseURL }) => {
  test.setTimeout(120_000);
  const root = mkdtempSync(join(tmpdir(), 'actions-revoke-'));
  try {
    await loginByApi(page);
    const workerId = await ensureFakeWorker(page, baseURL!);
    await expectThreadOffer(page.request, workerId, 'fakeacp', 'fake/m2');
    const csrf = (await page.context().cookies()).find(c => c.name === 'hub_csrf')!.value;
    const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
    const post = (url: string, data: object) => page.request.post(url, { headers, data });
    const project = await json<{ id: string }>(await post('/api/projects', { name: `revocation ${randomUUID()}`, rootPath: root, workerId }), 201);
    const workspace = await json<{ id: string }>(await post(`/api/projects/${project.id}/workspaces`, { workerId, kind: 'long_lived', mode: 'link', path: root }), 201);
    const draftId = `revoke-${randomUUID()}`;
    const draft = { projectId: project.id, workspaceId: workspace.id, workerId, agentId: 'fakeacp', model: 'fake/m2', options: {}, text: 'revocation fixture', attachmentIds: [] };
    const saved = await json<{ draft: { revision: number } }>(await page.request.put(`/api/me/thread-drafts/${draftId}`, { headers, data: { baseRevision: 0, body: draft } }));
    const { receipt } = await json<{ receipt: { threadId: string } }>(await post('/api/threads/launch', { ...draft, draftId, revision: saved.draft.revision, commandId: `cmd-${randomUUID()}` }), 202);
    const base = `/api/threads/${receipt.threadId}`;
    let scriptMode: 'allowed' | 'hold' | 'revoked' = 'allowed';
    let automationAllowed = true, reads = 0, release: (() => void) | undefined, fulfilled: (() => void) | undefined;
    const oldResponseDone = new Promise<void>(resolve => { fulfilled = resolve; });
    const writes: string[] = [];
    await page.route(`**${base}/project-scripts`, async route => {
      if (route.request().method() !== 'GET') { writes.push(route.request().method()); return route.fulfill({ status: 500 }); }
      reads++;
      if (scriptMode === 'hold') {
        await new Promise<void>(resolve => { release = resolve; });
        await route.fulfill({ json: { revision: 1, scripts: [{ id: 'check', label: 'Check', command: 'top-secret' }], canConfigure: true, canRun: true } });
        fulfilled!(); return;
      }
      return route.fulfill({ json: { revision: 1, scripts: [{ id: 'check', label: 'Check', ...(scriptMode === 'allowed' ? { command: 'top-secret' } : {}) }], canConfigure: scriptMode === 'allowed', canRun: true } });
    });
    await page.route(`**${base}/automations`, async route => {
      if (route.request().method() !== 'GET') { writes.push(route.request().method()); return route.fulfill({ status: 500 }); }
      return route.fulfill({ json: { automations: [{ id: 'auto', name: '计划', cron: '0 9 * * *', timeZone: 'UTC', enabled: true, nextRunAt: null, lastRun: { state: 'completed' }, capabilities: { pause: automationAllowed, resume: false, run: automationAllowed } }], capabilities: { create: automationAllowed }, ...(automationAllowed ? { selection: { agentId: 'fakeacp', model: 'fake/m2' } } : {}) } });
    });
    await page.goto(`/#/threads/${receipt.threadId}`);
    await page.getByRole('button', { name: '对话详情' }).click();
    const scripts = page.getByRole('region', { name: '项目脚本' });
    await scripts.getByRole('button', { name: '配置脚本' }).click();
    const editor = scripts.getByLabel('脚本命令，一行一条');
    await editor.fill('unsaved-secret');
    const before = reads;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect.poll(() => reads).toBeGreaterThan(before);
    await expect(editor).toHaveValue('unsaved-secret');
    const automation = page.getByRole('region', { name: '自动化' });
    await expect(automation.getByText('最近：已完成', { exact: true })).toBeVisible();
    await automation.getByRole('button', { name: '添加自动化' }).click();
    const prompt = automation.getByLabel('执行内容'); await prompt.fill('private prompt');
    scriptMode = 'hold'; await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect.poll(() => typeof release).toBe('function');
    scriptMode = 'revoked'; automationAllowed = false;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(editor).toHaveCount(0); await expect(prompt).toHaveCount(0);
    await expect(scripts.getByRole('button', { name: '运行 Check' })).toBeVisible();
    await expect(automation.getByRole('button', { name: '立即运行' })).toHaveCount(0);
    release!(); await oldResponseDone;
    await expect(scripts.getByRole('button', { name: '配置脚本' })).toHaveCount(0);
    await expect(editor).toHaveCount(0);
    expect(writes).toEqual([]);
  } finally { stopFakeWorker(); rmSync(root, { recursive: true, force: true }); }
});
