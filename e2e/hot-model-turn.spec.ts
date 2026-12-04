import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as base, expect } from '@playwright/test';
import { ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';

const test = base.extend<{ providerCleanup: { ids: string[]; headers?: { origin: string; 'x-hub-csrf': string } } }>({
  providerCleanup: [async ({ page }, use) => {
    const created: { ids: string[]; headers?: { origin: string; 'x-hub-csrf': string } } = { ids: [] };
    await use(created);
    const failures: string[] = [];
    for (const id of created.ids) {
      try {
        const response = await page.request.delete(`/api/providers/${encodeURIComponent(id)}`, { headers: created.headers });
        if (!response.ok()) failures.push(`${id}: HTTP ${response.status()} ${await response.text()}`);
      } catch (error) { failures.push(`${id}: ${String(error)}`); }
    }
    expect(failures, 'cleanup of providers created by this test').toEqual([]);
  }, { auto: true, timeout: 30_000 }]
});

for (const width of [390, 1280]) {
  test.describe(`同一 OpenCode 的回执与时间线 ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, isMobile: width === 390, hasTouch: width === 390 });
    test('选择模型不写入；每轮发送携带选择并使用该模型', async ({ page, baseURL, providerCleanup }, info) => {
      const root = mkdtempSync(join(tmpdir(), 'hub-hot-model-'));
      const gate = join(root, 'model');
      const ref = 'one-native-conversation';
      try {
        await loginByApi(page);
        const workerId = await ensureFakeWorker(page, baseURL!, 'opencode', {
          agentArgs: ['--session-ref', ref, '--model-resume-gate', gate, '--gate-dir', root]
        });
        const headers = { origin: baseURL!, 'x-hub-csrf': (await page.context().cookies()).find(c => c.name === 'hub_csrf')!.value };
        providerCleanup.headers = headers;
        const create = async (url: string, data: object) => {
          const res = await page.request.post(url, { data, headers });
          expect(res.ok(), `${url}: ${await res.text()}`).toBe(true);
          return res.json();
        };
        const read = async (url: string) => {
          const res = await page.request.get(url);
          expect(res.ok(), url).toBe(true);
          return res.json();
        };
        const unique = randomUUID().slice(0, 8);
        const a = `one-${unique}`, b = `two-${unique}`;
        const hot = `hub-${a}/second`, cross = `hub-${b}/third`;
        for (const [slug, ids] of [[a, ['first', 'second']], [b, ['third']]] as const) {
          const provider = await create('/api/providers', { slug, name: slug, scope: 'hub', protocol: 'openai-chat',
            baseUrl: 'http://127.0.0.1:1/v1', models: ids.map(id => ({ id })), routing: 'hub', apiKey: 'fixture' });
          providerCleanup.ids.push(provider.id);
        }
        const project = await create('/api/projects', { name: a, rootPath: root, workerId });
        const task = await create('/api/tasks', { projectId: project.id, title: a });
        const { id } = await create('/api/sessions/derive', { taskId: task.id, agentId: 'opencode', model: `hub-${a}/first` });
        const session = `/api/sessions/${id}`, eligibility = `${session}/model-switch`;
        const available = async () => expect.poll(() => read(eligibility), { timeout: 30_000 }).toMatchObject({ state: 'available' });
        await available();
        const original = await read(session);
        const writes: { path: string; body: unknown }[] = [];
        page.on('request', request => {
          const path = new URL(request.url()).pathname;
          if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method()) && path.startsWith('/api/')) writes.push({ path, body: request.postDataJSON() });
        });
        await page.goto(`/#/p/${project.id}/focus/${id}`);
        const trigger = page.getByTestId('session-model-trigger'), picker = page.getByTestId('session-model-picker');
        const open = () => width === 390 ? trigger.tap() : trigger.click();
        const row = (value: string) => picker.locator(`[data-model-id="${value}"]`);
        await open();
        await expect(picker).toBeVisible();
        await expect(row(hot)).toBeVisible();
        await expect(row(hot)).not.toHaveAttribute('data-disabled', '');
        await expect(row(cross)).toBeVisible();
        await expect(row(cross)).not.toHaveAttribute('data-disabled', '');
        expect(writes).toEqual([]);
        await page.keyboard.press('Escape');
        await expect(picker).toBeHidden();
        await open();
        await expect(picker).toBeVisible();
        await expect(trigger).toHaveAttribute('aria-expanded', 'true');
        await expect(row(hot)).not.toHaveAttribute('data-disabled', '');
        await expect(row(cross)).not.toHaveAttribute('data-disabled', '');
        await expect(row(cross)).not.toContainText('不可用');
        await expect(row(cross)).not.toContainText('新建会话');
        expect(writes).toEqual([]);
        await row(hot).click();
        await expect(trigger).toContainText('second');
        await expect(page.getByTestId('model-switch-confirm')).toHaveCount(0);
        await expect(page.getByTestId('model-switch-resume')).toHaveCount(0);
        await page.waitForTimeout(500);
        expect(writes).toEqual([]);
        expect(await read(session)).toMatchObject({ model: original.model, agentSessionRef: ref, workspaceId: original.workspaceId });
        expect(existsSync(`${gate}.loads`)).toBe(false);
        const draft = page.getByRole('textbox', { name: '发送消息' });
        await draft.fill('please-quiet:hello');
        const firstReceipt = page.waitForResponse(r => r.url().endsWith(`${session}/prompt`) && r.request().method() === 'POST');
        await page.getByRole('button', { name: '发送', exact: true }).click();
        expect((await firstReceipt).ok()).toBe(true);
        expect(writes).toHaveLength(1);
        expect(writes[0]).toMatchObject({ path: `${session}/prompt`, body: { text: 'please-quiet:hello', modelSelection: { agentId: 'opencode', model: hot } } });
        await expect.poll(() => existsSync(join(root, 'quiet-hello.started'))).toBe(true);
        await expect.poll(async () => (await read(session)).model).toBe(hot);
        const log = page.getByRole('log', { name: '会话记录' });
        const work = log.getByTestId('turn-hint');
        await expect(work).toHaveCount(1);
        await expect(work).toBeVisible();
        await expect(work).not.toContainText('等待模型首次回应');
        await expect(page.getByTestId('option-feedback').filter({ hasText: /之前已确认切换到|当前值以选择器为准/ })).toHaveCount(0);
        await page.screenshot({ path: info.outputPath(`working-${width}.png`) });
        writeFileSync(join(root, 'quiet-hello.go'), 'go');
        await expect(log.getByText('quiet:hello 放行', { exact: true })).toBeVisible();
        await expect(work).toHaveCount(0);
        // A second prompt confirms both the effective runtime model and retained selection.
        await draft.fill('please-report-effective-model');
        const hotReceipt = page.waitForResponse(r => r.url().endsWith(`${session}/prompt`) && r.request().method() === 'POST');
        await page.getByRole('button', { name: '发送', exact: true }).click();
        expect((await hotReceipt).ok()).toBe(true);
        expect(writes).toHaveLength(2);
        expect(writes[1]).toMatchObject({ path: `${session}/prompt`, body: { text: 'please-report-effective-model', modelSelection: { agentId: 'opencode', model: hot } } });
        await expect(log.getByText(`effective-model:${hot}`, { exact: true })).toBeVisible();
        await open();
        await expect(row(cross)).not.toHaveAttribute('data-disabled', '');
        await expect(row(cross)).not.toContainText('新建会话');
        await row(cross).click();
        await expect(page.getByTestId('model-switch-confirm')).toHaveCount(0);
        await expect(trigger).toContainText('third');
        await page.waitForTimeout(500);
        expect(writes).toHaveLength(2);
        await draft.fill('please-report-effective-model');
        const crossReceipt = page.waitForResponse(r => r.url().endsWith(`${session}/prompt`) && r.request().method() === 'POST');
        await page.getByRole('button', { name: '发送', exact: true }).click();
        expect((await crossReceipt).ok()).toBe(true);
        expect(writes).toHaveLength(3);
        expect(writes[2]).toMatchObject({ path: `${session}/prompt`, body: { text: 'please-report-effective-model', modelSelection: { agentId: 'opencode', model: cross } } });
        await expect(log.getByText(`effective-model:${cross}`, { exact: true })).toBeVisible();
        expect(await read(session)).toMatchObject({ id, agentSessionRef: ref, workerId, workspaceId: original.workspaceId });
        type History = { event: { kind: string } }[];
        await expect.poll(async () => (await read(`${session}/events`) as History).filter(e => e.event.kind === 'ended').length).toBe(3);
        const finalHistory: History = await read(`${session}/events`);
        expect(finalHistory.filter(e => e.event.kind === 'prompt')).toHaveLength(3);
        expect(finalHistory.filter(e => e.event.kind === 'ended')).toHaveLength(3);
        expect(readFileSync(join(root, 'quiet-hello.started'), 'utf8').trim().split('\n')).toHaveLength(1);
        expect(readFileSync(`${gate}.new`, 'utf8').trim().split('\n')).toEqual([ref]);
        expect(existsSync(`${gate}.loads`)).toBe(false);
      } finally {
        stopFakeWorker(); rmSync(root, { force: true, recursive: true });
      }
    });
  });
}
