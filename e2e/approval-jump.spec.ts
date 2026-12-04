import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';

test.afterAll(() => stopFakeWorker());
const shots = process.env['E2E_SCREENSHOTS'];

// 参照 t3code：有待审批时在输入框这里就能看到并去处理；卡片在视野里就不重复提示。
for (const width of [1280, 390]) {
  test.describe(`待审批 ${width}px`, () => {
  test.use({ viewport: { width, height: 844 }, hasTouch: width < 600, isMobile: width < 600 });
  test(`待审批提醒 ${width}px：卡片滚出视野时钉在输入框上方，点「去处理」到卡片并聚焦「允许」`, async ({ page, baseURL }) => {
    const dir = mkdtempSync(join(tmpdir(), 'e2e-approval-jump-'));
    try {
      await loginByApi(page);
      const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
      const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
      const workerId = await ensureFakeWorker(page, baseURL!);
      const project = (await (await page.request.post('/api/projects', { data: { name: `审批提醒 ${width} ${Date.now().toString(36)}`, rootPath: dir, workerId }, headers })).json()) as { id: string };
      const task = (await (await page.request.post('/api/tasks', { data: { projectId: project.id, title: '审批' }, headers })).json()) as { id: string };
      const derived = await page.request.post('/api/sessions/derive', { data: { taskId: task.id, agentId: FAKE_AGENT_ID, model: '' }, headers });
      expect(derived.status(), await derived.text()).toBe(201);
      const { id } = (await derived.json()) as { id: string };
      const sent = await page.request.post(`/api/sessions/${id}/prompt`, { data: { text: '你好', attachments: [] }, headers });
      expect(sent.ok(), await sent.text()).toBe(true);
      await expect
        .poll(async () => ((await (await page.request.get(`/api/sessions/${id}/events`)).json()) as Array<{ event?: { kind?: string } }>).some((entry) => entry.event?.kind === 'ended'), { timeout: 30_000 })
        .toBe(true);
      let answered = 0;
      await page.route(`**/api/sessions/${id}/events**`, async (route) => {
        const response = await route.fetch();
        const entries = (await response.json()) as Array<{ seq: number; event?: Record<string, unknown> }>;
        const last = entries[entries.length - 1]!;
        const request = { kind: 'approval', phase: 'request', id: 'run_j:req_1', title: 'rm -rf build/', expiresAt: Date.now() + 600_000 };
        const long = { kind: 'text', delta: Array.from({ length: 80 }, (_, i) => `第 ${i + 1} 行说明`).join('\n\n') };
        await route.fulfill({ response, json: [...entries, ...[request, long].map((event, index) => ({ ...last, seq: last.seq + index + 1, event }))] });
      });
      await page.route(`**/api/sessions/${id}/approvals/**`, (route) => {
        answered += 1;
        return route.fulfill({ status: 202, json: { requested: true } });
      });
      await page.goto(`/#/p/${project.id}/focus/${id}`);
      const card = page.getByRole('log', { name: '会话记录' }).getByTestId('msg-approval').last();
      await expect(card).toHaveAttribute('data-state', 'open');
      await expect(page.getByText('第 80 行说明')).toBeVisible();
      const jump = page.getByTestId('approval-jump');
      await expect(jump).toBeVisible();
      await expect(jump).toHaveText(/需要你批准/);
      if (shots) await page.screenshot({ path: `${shots}/approval-jump-${width}.png` });
      const go = page.getByTestId('approval-jump-go');
      if (width < 600) await go.tap(); else await go.click();
      await expect(card).toBeInViewport({ ratio: 0.5 });
      await expect(card.getByTestId('approval-allow')).toBeFocused();
      await expect(jump).toBeHidden();
      if (shots) await page.screenshot({ path: `${shots}/approval-jumped-${width}.png` });
      expect(answered).toBe(0);
      await card.getByTestId('approval-allow').click();
      await expect(card.getByTestId('approval-submitted')).toBeVisible();
      expect(answered).toBe(1);
      // 回答后滚开也不再提醒
      await page.getByText('第 80 行说明').scrollIntoViewIfNeeded();
      await page.waitForTimeout(1_500);
      await expect(jump).toHaveCount(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  });
}
