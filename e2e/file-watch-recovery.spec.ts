import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { openSessionTool } from './session-tools.ts';
import { expectDraft } from './composer-draft.ts';

for (const width of [390, 1440]) {
  test(`文件订阅失效、恢复与敏感内容重新确认 ${width}px`, async ({ page, baseURL }) => {
    await page.setViewportSize({ width, height: 844 });
    const root = mkdtempSync(join(tmpdir(), 'file-watch-'));
    try {
      await loginByApi(page);
      const workerId = await ensureFakeWorker(page, baseURL!);
      const csrf = (await page.context().cookies()).find((c) => c.name === 'hub_csrf')?.value ?? '';
      const post = async (url: string, data: unknown) => {
        const response = await page.request.post(url, { headers: { origin: baseURL!, 'x-hub-csrf': csrf }, data });
        expect(response.status(), await response.text()).toBe(201);
        return response.json();
      };
      const project = await post('/api/projects', { name: `订阅恢复 ${width}` });
      const task = await post('/api/tasks', { projectId: project.id, title: '订阅恢复' });
      const ws = await post(`/api/projects/${project.id}/workspaces`, { workerId, mode: 'empty', kind: 'long_lived', path: root });
      writeFileSync(join(root, '.env.test'), 'WATCH_TEST_SECRET=private-fixture');
      writeFileSync(join(root, 'readme.txt'), '保留文件列表');
      const session = await post('/api/sessions/derive', { workerId, workspaceId: ws.id, taskId: task.id, agentId: FAKE_AGENT_ID, model: '' });
      // Isolate this browser's file stream; every subscription explicitly becomes ready.
      await page.addInitScript(() => {
        const Native = window.EventSource;
        const streams: EventTarget[] = [];
        class FileStream extends EventTarget {
          static CONNECTING = 0; static OPEN = 1; static CLOSED = 2;
          readyState = 1;
          constructor() { super(); streams.push(this); queueMicrotask(() => this.dispatchEvent(new Event('ready'))); }
          close() { this.readyState = 2; }
        }
        (window as any).__fileStreams = streams;
        (window as any).EventSource = class extends Native {
          constructor(url: string | URL, options?: EventSourceInit) {
            if (String(url).includes('/files/events?')) return new FileStream() as unknown as EventSource;
            super(url, options);
          }
        };
      });
      const reads: string[] = [];
      page.on('request', (request) => {
        const url = new URL(request.url());
        if (url.pathname.endsWith('/files/content') && url.searchParams.get('confirm') === '1') reads.push(url.searchParams.get('path') ?? '');
      });
      await page.goto(`/#/p/${project.id}/focus/${session.id}`);
      const draft = page.getByRole('textbox', { name: '发送消息' });
      await draft.fill('保留这条草稿');
      await openSessionTool(page, 'files');
      const panel = page.getByTestId('files-panel-files');
      await expect(panel.getByTestId('files-watch-stale')).toHaveCount(0);
      await expect(panel.locator('[data-path="readme.txt"]')).toBeVisible();
      await panel.getByTestId('files-show-sensitive').check();
      page.once('dialog', (dialog) => void dialog.accept());
      await panel.locator('[data-path=".env.test"]').click();
      await expect(panel.getByTestId('file-content')).toContainText('WATCH_TEST_SECRET');
      expect(reads).toHaveLength(1);
      await page.evaluate(() => {
        const streams = (window as any).__fileStreams as EventTarget[];
        streams[streams.length - 1]!.dispatchEvent(new Event('error'));
      });
      await expect(panel.getByTestId('files-watch-stale')).toBeVisible();
      await expect(panel.getByTestId('file-content')).toHaveCount(0);
      // Reject authority verification and prove an old ready event cannot restore it.
      await page.route(`**/api/sessions/${session.id}/files/context*`, (route) => route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: { code: 'forbidden', message: '无文件读取权限' } }) }));
      await page.evaluate(() => {
        const streams = (window as any).__fileStreams as EventTarget[];
        streams[streams.length - 1]!.dispatchEvent(new Event('ready'));
      });
      const denied = page.waitForResponse((response) => response.url().includes(`/api/sessions/${session.id}/files/context`) && response.status() === 403);
      await panel.getByTestId('files-watch-reconnect').click();
      await denied;
      await expect(panel.getByTestId('files-watch-stale')).toBeVisible();
      await expect(panel.getByTestId('file-content')).toHaveCount(0);
      await page.unroute(`**/api/sessions/${session.id}/files/context*`);
      await panel.getByTestId('files-watch-reconnect').click();
      await expect(panel.getByTestId('files-watch-stale')).toHaveCount(0);
      const confirm = panel.getByRole('button', { name: '打开敏感文件' });
      await expect(confirm).toBeVisible();
      expect(reads).toHaveLength(1);
      page.once('dialog', (dialog) => void dialog.dismiss());
      await confirm.click();
      expect(reads).toHaveLength(1);
      await expect(panel.getByTestId('file-content')).toHaveCount(0);
      page.once('dialog', (dialog) => void dialog.accept());
      await confirm.click();
      await expect(panel.getByTestId('file-content')).toContainText('WATCH_TEST_SECRET');
      expect(reads).toHaveLength(2);
      if (await panel.getByTestId('files-back').isVisible()) await panel.getByTestId('files-back').click();
      await expect(panel.locator('[data-path="readme.txt"]')).toBeVisible();
      await panel.locator('[data-path="readme.txt"]').click();
      await expect(panel.getByTestId('file-content')).toContainText('保留文件列表');
      await page.route(`**/api/sessions/${session.id}/files/context*`, (route) => route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: { code: 'forbidden', message: '无文件读取权限' } }) }));
      const deniedAgain = page.waitForResponse((response) => response.url().includes(`/api/sessions/${session.id}/files/context`) && response.status() === 403);
      await page.evaluate(() => {
        const streams = (window as any).__fileStreams as EventTarget[];
        streams[streams.length - 1]!.dispatchEvent(new Event('error'));
      });
      await panel.getByTestId('files-watch-reconnect').click();
      await deniedAgain;
      await expect(panel.getByText('无法验证文件访问权限，内容已隐藏。')).toBeVisible();
      await expect(panel.getByTestId('file-content')).toHaveCount(0);
      await page.unroute(`**/api/sessions/${session.id}/files/context*`);
      await page.getByTestId('session-back-to-chat').click();
      await expectDraft(draft, '保留这条草稿');
    } finally {
      stopFakeWorker();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
