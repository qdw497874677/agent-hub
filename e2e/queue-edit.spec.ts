import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { expectDraft } from './composer-draft.ts';

const gate = mkdtempSync(join(tmpdir(), 'e2e-queue-edit-'));
test.afterAll(() => { stopFakeWorker(); rmSync(gate, { recursive: true, force: true }); });
const shots = process.env['E2E_SCREENSHOTS'];

// 参照 t3code：排队的消息可以拉回输入框改。撤回 = 放回输入框；Alt+↑ 撤回最后一条。
for (const width of [1280, 390]) {
  test.describe(`编辑排队消息 ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: width < 600, isMobile: width < 600 });

    test('撤回后原文回到输入框，草稿不被覆盖', async ({ page, baseURL }) => {
      const dir = mkdtempSync(join(tmpdir(), 'e2e-queue-edit-proj-'));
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
        const project = await post('/api/projects', { name: `排队编辑 ${width} ${Date.now()}`, rootPath: dir, workerId }) as { id: string };
        const task = await post('/api/tasks', { projectId: project.id, title: '排队' }) as { id: string };
        const session = await post('/api/sessions/derive', { taskId: task.id, agentId: FAKE_AGENT_ID, model: '' }) as { id: string };
        await page.goto(`/#/p/${project.id}/focus/${session.id}`);
        await post(`/api/sessions/${session.id}/prompt`, { text: `please-hold:q${width}`, briefing: false });
        await expect(page.getByTestId('composer-primary-action')).toHaveAttribute('aria-label', '中断');
        await post(`/api/sessions/${session.id}/prompt`, { text: '排队的第一句', briefing: false });
        const first = page.getByTestId('msg-user').filter({ hasText: '排队的第一句' });
        const withdraw = first.getByRole('button', { name: '撤回' });
        await expect(withdraw).toBeVisible();
        if (shots) await page.screenshot({ path: `${shots}/queued-${width}.png` });
        const draft = page.getByLabel('发送消息');
        if (width < 600) await withdraw.tap(); else await withdraw.click();
        await expectDraft(draft, '排队的第一句');
        await expect(first.getByTestId('delivery-note')).toHaveText('已撤回 · 没有发给 agent');
        if (shots) await page.screenshot({ path: `${shots}/withdrawn-${width}.png` });

        if (width >= 600) {
          // Alt+↑：撤回最后一条排队消息，接在已有草稿后面
          await post(`/api/sessions/${session.id}/prompt`, { text: '排队的第二句', briefing: false });
          const second = page.getByTestId('msg-user').filter({ hasText: '排队的第二句' });
          await expect(second.getByRole('button', { name: '撤回' })).toBeVisible();
          await draft.click();
          await page.keyboard.press('Alt+ArrowUp');
          await expectDraft(draft, '排队的第一句\n\n排队的第二句');
          await expect(second.getByTestId('delivery-note')).toHaveText('已撤回 · 没有发给 agent');
          // 没有可撤回的：Alt+↑ 什么都不做
          await page.keyboard.press('Alt+ArrowUp');
          await expectDraft(draft, '排队的第一句\n\n排队的第二句');
        }
        writeFileSync(join(gate, `hold-q${width}.go`), '');
        await expect(page.getByTestId('composer-primary-action')).not.toHaveAttribute('aria-label', '中断', { timeout: 20_000 });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}
