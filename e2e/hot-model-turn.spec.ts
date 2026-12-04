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
    test('同来源热切后可切另一来源；发送只显示本轮工作行', async ({ page, baseURL, providerCleanup }, info) => {
      const root = mkdtempSync(join(tmpdir(), 'hub-hot-model-'));
      const gate = join(root, 'model');
      const ref = 'one-native-conversation';
      let unblock = () => {};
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
        let hold = false, trapped = 0;
        const wait = new Promise<void>(resolve => { unblock = resolve; });
        await page.route(`**${eligibility}`, async route => {
          if (route.request().method() === 'GET' && hold) { trapped++; await wait; }
          await route.continue();
        });
        await page.goto(`/#/p/${project.id}/focus/${id}`);
        const trigger = page.getByTestId('session-model-trigger'), picker = page.getByTestId('session-model-picker');
        const open = () => width === 390 ? trigger.tap() : trigger.click();
        const row = (value: string) => picker.locator(`[data-model-id="${value}"]`);
        await open();
        await expect(row(cross)).not.toHaveAttribute('data-disabled', '');
        await page.keyboard.press('Escape');
        await expect(picker).toBeHidden();
        hold = true;
        await open();
        await expect.poll(() => trapped).toBeGreaterThan(0);
        await expect(picker).toBeVisible();
        await expect(trigger).toHaveAttribute('aria-expanded', 'true');
        await expect(row(cross)).toHaveAttribute('data-disabled', '');
        await expect(row(cross)).not.toContainText('不可用');
        await expect(row(cross)).not.toContainText('新建会话');
        hold = false; unblock();
        await expect(row(cross)).not.toHaveAttribute('data-disabled', '');
        const result = page.waitForResponse(r => r.url().endsWith(`${session}/options`) && r.request().method() === 'POST');
        await row(hot).click();
        expect(await (await result).json()).toMatchObject({ state: 'confirmed' });
        await expect(trigger).toContainText('second');
        await available();
        expect(await read(session)).toMatchObject({ model: hot, agentSessionRef: ref, workspaceId: original.workspaceId });
        expect(existsSync(`${gate}.loads`)).toBe(false);
        const draft = page.getByRole('textbox', { name: '发送消息' });
        await draft.fill('please-quiet:hello');
        await page.getByRole('button', { name: '发送', exact: true }).click();
        await expect.poll(() => existsSync(join(root, 'quiet-hello.started'))).toBe(true);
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
        await open();
        await expect(row(cross)).not.toHaveAttribute('data-disabled', '');
        await expect(row(cross)).not.toContainText('新建会话');
        const candidates = await read(eligibility);
        expect(candidates.hotSource).toBe(hot);
        expect(candidates.hotModels).toContain(cross);
        const switchReceipt = page.waitForResponse(r => r.url().endsWith(eligibility) && r.request().method() === 'POST');
        await row(cross).click();
        await expect(page.getByTestId('model-switch-confirm')).toHaveCount(0);
        const switched = await switchReceipt;
        expect(switched.request().postDataJSON()).toEqual({ mode: 'hot', expectedModel: hot, model: cross });
        expect(await switched.json()).toMatchObject({ state: 'applied', target: cross });
        await available();
        expect(await read(session)).toMatchObject({ id, model: cross, agentSessionRef: ref, workerId, workspaceId: original.workspaceId });
        const history: { event: { kind: string } }[] = await read(`${session}/events`);
        expect(history.filter(e => e.event.kind === 'prompt')).toHaveLength(1);
        expect(history.filter(e => e.event.kind === 'ended')).toHaveLength(1);
        expect(readFileSync(`${gate}.new`, 'utf8').trim().split('\n')).toEqual([ref]);
        expect(existsSync(`${gate}.loads`)).toBe(false);
      } finally {
        unblock();
        stopFakeWorker(); rmSync(root, { force: true, recursive: true });
      }
    });
  });
}
