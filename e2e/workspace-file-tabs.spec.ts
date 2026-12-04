import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { openSessionTool } from './session-tools.ts';
import { expectDraft } from './composer-draft.ts';

for (const width of [390, 1440]) {
  test.describe(`工作区文件标签 ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, isMobile: width < 640, hasTouch: width < 640 });
    test('从真实回复定位同一文件的两行；保留草稿和权限边界', async ({ page, baseURL }, info) => {
      const root = mkdtempSync(join(tmpdir(), 'ws-doc-'));
      try {
        await loginByApi(page);
        const origin = baseURL!;
        const workerId = await ensureFakeWorker(page, origin);
        const csrf = (await page.context().cookies(origin)).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
        const post = async (url: string, data: unknown, code: number) => {
          const res = await page.request.post(url, { headers: { origin, 'x-hub-csrf': csrf }, data });
          expect(res.status(), await res.text()).toBe(code);
          return res.json();
        };
        const project = await post('/api/projects', { name: `文档阅读 ${width}` }, 201);
        const task = await post('/api/tasks', { projectId: project.id, title: '阅读文档' }, 201);
        const dir = join(root, 'work');
        mkdirSync(dir);
        const ws = await post(`/api/projects/${project.id}/workspaces`, { workerId, mode: 'empty', kind: 'long_lived', path: dir }, 201);
        mkdirSync(join(dir, 'src'), { recursive: true });
        writeFileSync(join(dir, 'src/readme.md'), Array.from({ length: 100 }, (_, i) => i === 0 ? '# 资源阅读' : `文档第 ${i + 1} 行`).join('\n'));
        writeFileSync(join(dir, '.env.test'), 'LOCAL_TEST_ONLY=private-fixture');
        const session = await post('/api/sessions/derive', { workerId, workspaceId: ws.id, taskId: task.id, agentId: FAKE_AGENT_ID, model: '' }, 201);
        await post(`/api/sessions/${session.id}/prompt`, { text: 'please-test-workspace-file-links' }, 202);
        const badWrites: string[] = [], confirmedReads: string[] = [];
        page.on('request', (req) => {
          const url = new URL(req.url());
          if (req.method() !== 'GET' && /\/(?:prompt|derive|terminals|share)(?:\/|$)/.test(url.pathname)) badWrites.push(url.pathname);
          if (url.pathname.endsWith('/files/content') && url.searchParams.get('confirm') === '1') confirmedReads.push(url.pathname);
        });
        await page.goto(`/#/p/${project.id}/focus/${session.id}`);
        const log = page.getByRole('log', { name: '会话记录' });
        const draft = page.getByRole('textbox', { name: '发送消息' });
        await expect(log.getByRole('button', { name: '起点' })).toBeVisible();
        await draft.fill('只阅读，不发送这条草稿');
        const doc = page.getByTestId('workspace-resource-view');
        const back = page.getByTestId('workspace-resource-back');
        for (const [label, line] of [['起点', 2], ['终点', 70]] as const) {
          await log.getByRole('button', { name: label }).click();
          const target = doc.locator(`[data-target-line="${line}"]`);
          await expect(target).toContainText(`文档第 ${line} 行`);
          await expect(target).toBeInViewport();
          if (line === 2) {
            await doc.getByRole('button', { name: '预览', exact: true }).click();
            await expect(doc.getByRole('heading', { name: '资源阅读' })).toBeVisible();
            await doc.getByRole('button', { name: '源码', exact: true }).click();
            await expect(target).toBeInViewport();
          }
          await expect(page.getByTestId('session-tab-trigger').filter({ visible: true })).toHaveAccessibleName(/共 2 个/);
          if (width >= 1140 && line === 70) {
            await page.getByTestId('workspace-resource-split').click();
            await expect(log).toBeVisible();
          }
          if (line === 70) await page.screenshot({ path: info.outputPath(`workspace-file-${width}.png`) });
          await back.click();
          await expectDraft(draft, '只阅读，不发送这条草稿');
        }
        // Nothing is read on consent denial, and switching away must forget prior consent.
        await log.getByRole('button', { name: '受保护的配置' }).click();
        const confirm = doc.getByRole('button', { name: '打开敏感文件' });
        await expect(confirm).toBeVisible();
        page.once('dialog', dialog => dialog.dismiss());
        await confirm.click();
        await expect(page.getByText('LOCAL_TEST_ONLY=private-fixture', { exact: false })).not.toBeVisible();
        expect(confirmedReads).toHaveLength(0);
        page.once('dialog', dialog => dialog.accept());
        await confirm.click();
        await expect(doc.getByTestId('file-content')).toContainText('LOCAL_TEST_ONLY=private-fixture');
        expect(confirmedReads).toHaveLength(1);
        // Simulate the next authority check observing a revoked grant on an already-open tab.
        const contextURL = `**/api/sessions/${session.id}/files/context*`;
        await page.route(contextURL, route => route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: { code: 'forbidden', message: '无文件读取权限' } }) }));
        await expect(doc.getByTestId('files-error')).toHaveText('无文件读取权限', { timeout: 15_000 });
        await expect(doc.getByTestId('file-content')).toHaveCount(0);
        await page.unroute(contextURL);
        await back.click();
        await expect(page.getByText('LOCAL_TEST_ONLY=private-fixture', { exact: false })).toHaveCount(0);
        await log.getByRole('button', { name: '受保护的配置' }).click();
        await expect(confirm).toBeVisible();
        expect(confirmedReads).toHaveLength(1);
        expect(badWrites).toHaveLength(0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        const persisted = await page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith('agent-hub.session-document-tabs:')));
        expect(JSON.stringify(persisted)).not.toContain('src/readme.md');
        await back.click();
        await expectDraft(draft, '只阅读，不发送这条草稿');
        // Per-account drafts are deliberately in-memory only, not durable across reload.
        await page.reload();
        await expectDraft(draft, '');
        await expect(page.getByTestId('session-tab-trigger').filter({ visible: true })).toHaveAccessibleName(/共 1 个/);
        await openSessionTool(page, 'files');
        const treePanel = page.getByTestId('files-panel-files');
        await treePanel.locator('[data-path="src"]').click();
        await treePanel.locator('[data-path="src/readme.md"]').click();
        await treePanel.getByTestId('file-open-tab').click();
        await expect(doc.getByRole('heading', { name: '资源阅读' })).toBeVisible();
        if (width < 640) await page.getByTestId('session-tab-trigger').filter({ visible: true }).click();
        await page.getByTestId('workspace-resource-close').filter({ visible: true }).click();
        await expect(doc).toHaveCount(0);
        await expect(treePanel.getByTestId('file-content')).toContainText('文档第 70 行');
        expect(badWrites).toHaveLength(0);
      } finally {
        stopFakeWorker();
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
}
