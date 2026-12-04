import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { expectThreadOffer } from './thread-worker-ready.ts';
import { loginByApi } from './login.ts';

test.afterAll(() => stopFakeWorker());
for (const width of [1280, 390]) {
  test.describe(`个人对话整理 ${width}`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: width < 600, isMobile: width < 600 });
    test('真实对话的重命名、置顶、归档和恢复不影响草稿及投递；拒绝时保留改稿', async ({ page, baseURL }) => {
      test.setTimeout(120_000);
      const dir = mkdtempSync(join('/tmp', 'thread-org-'));
      try {
        await loginByApi(page);
        const workerId = await ensureFakeWorker(page, baseURL!, 'opencode');
        await expectThreadOffer(page.request,workerId,'opencode','fake/m2');
        const csrf = (await page.context().cookies()).find(cookie => cookie.name === 'hub_csrf')!.value;
        const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
        const projectResponse = await page.request.post('/api/projects', { data: { name: `organization ${Date.now()} ${width}`, rootPath: dir, workerId }, headers });
        expect(projectResponse.status()).toBe(201);
        const project = await projectResponse.json() as { id: string };
        const workspaceResponse = await page.request.post(`/api/projects/${project.id}/workspaces`, { data: { workerId, kind: 'long_lived', mode: 'link', path: dir }, headers });
        expect(workspaceResponse.status()).toBe(201);
        const workspace = await workspaceResponse.json() as { id: string };
        const draftBody = { projectId: project.id, workspaceId: workspace.id, workerId, agentId: 'opencode', model: 'fake/m2', options: {}, text: '个人列表原始名称', attachmentIds: [] };
        const draftId = `organization-${width}-${Date.now()}`;
        const draftUrl = `/api/me/thread-drafts/${draftId}`;
        expect((await page.request.put(draftUrl, { data: { baseRevision: 0, body: draftBody }, headers })).status()).toBe(200);
        const draft = await (await page.request.get(draftUrl)).json() as { draft: { revision: number } };
        const launch = await page.request.post('/api/threads/launch', { data: { ...draftBody, draftId, revision: draft.draft.revision, commandId: `launch-${width}` }, headers });
        expect(launch.status(),await launch.text()).toBe(202);
        const { receipt } = await launch.json() as { receipt: { threadId: string; sessionId: string; deliveryId: string } };
        const deliveriesUrl = `/api/sessions/${receipt.sessionId}/deliveries`;
        await expect.poll(async () => {
          const deliveries = await (await page.request.get(deliveriesUrl)).json() as { id: string; state: string }[];
          const events = await (await page.request.get(`/api/sessions/${receipt.sessionId}/events`)).json() as { event: { kind: string; deliveryId?: string; outcome?: string } }[];
          return deliveries.some(item => item.id === receipt.deliveryId && item.state === 'delivered') &&
            events.some(({ event }) => event.kind === 'ended' && event.deliveryId === receipt.deliveryId && event.outcome === 'done');
        }, { timeout: 90_000 }).toBe(true);
        const beforeDeliveries = await (await page.request.get(deliveriesUrl)).json();
        const beforeDraft = await (await page.request.get(draftUrl)).json();
        let writes = 0;
        page.on('request', request => { if (request.method() === 'PUT' && new URL(request.url()).pathname.startsWith('/api/me/thread-organization/')) writes++; });
        await page.goto(`${process.env['E2E_WEB_URL'] ?? ''}/#/p/${project.id}/list`);
        if (width < 600) await page.getByRole('button', { name: '打开侧栏' }).click();
        const sidebar = width < 600 ? page.getByTestId('nav-sheet') : page.getByTestId('project-sidebar').filter({ visible: true });
        const rows = sidebar.getByTestId('organization-thread-row');
        await expect(rows.filter({ hasText: '个人列表原始名称' })).toBeVisible();
        expect(writes).toBe(0);
        const menu = async (title: string) => sidebar.getByRole('button', { name: `${title} 的对话操作` }).click();
        await menu('个人列表原始名称');
        await page.getByRole('menuitem', { name: '重命名' }).click();
        await page.getByLabel('个人名称（留空使用原名称）').fill('我的私人名称');
        await page.getByRole('button', { name: '保存', exact: true }).click();
        await expect(rows.filter({ hasText: '我的私人名称' })).toBeVisible();
        await menu('我的私人名称'); await page.getByRole('menuitem', { name: '置顶', exact: true }).click();
        await expect(sidebar.getByRole('heading', { name: '置顶' })).toBeVisible();
        await menu('我的私人名称'); await page.getByRole('menuitem', { name: '归档', exact: true }).click();
        await expect(rows.filter({ hasText: '我的私人名称' })).toHaveCount(0);
        await sidebar.getByRole('button', { name: /已归档/ }).click();
        await expect(rows.filter({ hasText: '我的私人名称' })).toBeVisible();
        await menu('我的私人名称'); await page.getByRole('menuitem', { name: '恢复', exact: true }).click();
        await expect(sidebar.getByRole('heading', { name: '置顶' })).toBeVisible();
        expect(writes).toBe(4);
        expect(await (await page.request.get(deliveriesUrl)).json()).toEqual(beforeDeliveries);
        expect(await (await page.request.get(draftUrl)).json()).toEqual(beforeDraft);
        const directory = await (await page.request.get(`/api/projects/${project.id}/threads`)).json() as { threads: { threadId: string; title: string }[] };
        expect(directory.threads.find(item => item.threadId === receipt.threadId)?.title).toBe('个人列表原始名称');
        await page.route(`**/api/me/thread-organization/${receipt.threadId}`, route => route.request().method() === 'PUT' ? route.fulfill({ status: 403, json: { error: 'denied' } }) : route.continue());
        await menu('我的私人名称'); await page.getByRole('menuitem', { name: '重命名' }).click();
        await page.getByLabel('个人名称（留空使用原名称）').fill('未确认的修改');
        await page.getByRole('button', { name: '保存', exact: true }).click();
        await expect(page.getByRole('alert').filter({ hasText: '保存未确认' })).toBeVisible();
        await expect(page.getByLabel('个人名称（留空使用原名称）')).toHaveValue('未确认的修改');
        await expect(rows.filter({ hasText: '我的私人名称' })).toBeVisible();
        await page.screenshot({ path: test.info().outputPath(`thread-organization-${width}.png`) });
        await page.route('**/api/me/thread-organization?**', route => route.fulfill({ status: 403, json: { error: 'denied' } }));
        await page.reload();
        if (width < 600) await page.getByRole('button', { name: '打开侧栏' }).click();
        await expect(sidebar.getByRole('alert').filter({ hasText: '对话读取失败' })).toBeVisible();
        await expect(rows).toHaveCount(0);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  });
}
