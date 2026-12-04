import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { expectDraft } from './composer-draft.ts';

// 整个文件共用一个假 Worker，门控目录也只建一次（Worker 复用时不会换参数）。
const gate = mkdtempSync(join(tmpdir(), 'e2e-model-deferred-'));
test.afterAll(() => { stopFakeWorker(); rmSync(gate, { recursive: true, force: true }); });
const shots = process.env['E2E_SCREENSHOTS'];

// 参照 t3code：模型是下一条消息的设置。本轮还在跑时选的模型不打断这一轮，结束后再切；不弹确认框。
for (const width of [1280, 390]) {
  test.describe(`回合中换模型 ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: width < 600, isMobile: width < 600 });

    test('本轮结束后再切，可撤销，不弹框', async ({ page, baseURL }) => {
      const dir = mkdtempSync(join(tmpdir(), 'e2e-model-deferred-proj-'));
      try {
        await loginByApi(page);
        const workerId = await ensureFakeWorker(page, baseURL!, FAKE_AGENT_ID, { agentArgs: ['--gate-dir', gate] });
        const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')!.value;
        const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
        const post = async (url: string, data: object) => {
          const response = await page.request.post(url, { data, headers });
          expect(response.ok(), await response.text()).toBe(true);
          return response.json();
        };
        const project = await post('/api/projects', { name: `回合中换模型 ${width} ${Date.now()}`, rootPath: dir, workerId }) as { id: string };
        const task = await post('/api/tasks', { projectId: project.id, title: '换模型' }) as { id: string };
        const session = await post('/api/sessions/derive', { taskId: task.id, agentId: FAKE_AGENT_ID, model: '' }) as { id: string };
        const writes: unknown[] = [];
        page.on('request', (request) => {
          if (request.method() === 'POST' && /\/api\/sessions\/[^/]+\/options/.test(request.url())) writes.push(request.postDataJSON());
        });
        await page.goto(`/#/p/${project.id}/focus/${session.id}`);
        const trigger = page.getByTestId('session-model-trigger');
        await expect(trigger).toContainText('A');
        await post(`/api/sessions/${session.id}/prompt`, { text: `please-hold:m${width}`, briefing: false });
        await expect(page.getByTestId('composer-primary-action')).toHaveAttribute('aria-label', '中断');
        const draft = page.getByLabel('发送消息');
        await draft.click();
        await page.keyboard.type('先写着');
        const picker = page.getByTestId('session-model-picker');
        const pick = async (id: string) => {
          if (width < 600) await trigger.tap(); else await trigger.click();
          await expect(picker).toBeVisible();
          const row = picker.locator(`[data-model-id="${id}"]`);
          if (width < 600) await row.tap(); else await row.click();
          await expect(picker).toBeHidden();
        };
        await pick('b');
        const bar = page.getByTestId('model-switch-deferred');
        await expect(bar).toContainText('本轮结束后切换到 B');
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await expect(trigger).toContainText('A');
        if (shots) await page.screenshot({ path: `${shots}/model-deferred-${width}.png` });
        // 撤销：什么都不写
        await bar.getByRole('button', { name: '撤销' }).click();
        await expect(bar).toBeHidden();
        await expectDraft(draft, '先写着');
        // 再选一次，选回当前模型也等于撤销
        await pick('b');
        await expect(bar).toBeVisible();
        await pick('a');
        await expect(bar).toBeHidden();
        await pick('b');
        await expect(bar).toBeVisible();
        await page.waitForTimeout(500);
        expect(writes).toEqual([]);
        // 这一轮结束 → 切到 B
        writeFileSync(join(gate, `hold-m${width}.go`), '');
        await expect(page.getByTestId('composer-primary-action')).not.toHaveAttribute('aria-label', '中断', { timeout: 20_000 });
        await expect(bar).toBeHidden();
        await expect(trigger).toContainText('B');
        await expectDraft(draft, '先写着');
        // 空闲时同来源换模型：照旧立刻切，没有条也没有框
        await pick('a');
        await expect(bar).toHaveCount(0);
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await expect(trigger).toContainText('A');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}
