import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';

test.afterAll(() => stopFakeWorker());
const shots = process.env['E2E_SCREENSHOTS'];

// 参照 t3code（designs/02）：卡片滚出视野时，输入框上方的审批条可以直接允许 / 拒绝；和卡片共用提交状态，只提交一次。
for (const width of [1280, 390]) {
  test.describe(`待审批 ${width}px`, () => {
  test.use({ viewport: { width, height: 844 }, hasTouch: width < 600, isMobile: width < 600 });
  test(`审批条 ${width}px：直接允许，卡片同步，只提交一次；「在记录里看」跳到卡片`, async ({ page, baseURL }) => {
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
      let releaseAnswer: () => void = () => {};
      const answerGate = new Promise<void>((resolve) => { releaseAnswer = resolve; });
      const decisions: string[] = [];
      await page.route(`**/api/sessions/${id}/approvals/**`, async (route) => {
        answered += 1;
        decisions.push((route.request().postDataJSON() as { decision: string }).decision);
        await answerGate;
        return route.fulfill({ status: 202, json: { requested: true } });
      });
      await page.goto(`/#/p/${project.id}/focus/${id}`);
      const card = page.getByRole('log', { name: '会话记录' }).getByTestId('msg-approval').last();
      await expect(card).toHaveAttribute('data-state', 'open');
      await expect(page.getByText('第 80 行说明')).toBeVisible();
      const bar = page.getByTestId('approval-bar');
      await expect(bar).toBeVisible();
      await expect(bar).toContainText('需要你批准');
      await expect(bar).toContainText('rm -rf build/');
      await expect(bar.getByTestId('approval-bar-allow')).toBeVisible();
      await expect(bar.getByTestId('approval-bar-deny')).toBeVisible();
      // 不抢焦点：打字的地方不会被挪走
      await expect(bar.getByTestId('approval-bar-allow')).not.toBeFocused();
      if (shots) await page.screenshot({ path: `${shots}/approval-bar-${width}.png` });
      // 「在记录里看」：跳到卡片，焦点到卡片的「允许」，条收起（卡片就在眼前）
      const go = page.getByTestId('approval-jump-go');
      if (width < 600) await go.tap(); else await go.click();
      await expect(card).toBeInViewport({ ratio: 0.5 });
      await expect(card.getByTestId('approval-allow')).toBeFocused();
      await expect(bar).toBeHidden();
      expect(answered).toBe(0);
      // 滚回底部，条又出现；在条里回答
      await page.getByText('第 80 行说明').scrollIntoViewIfNeeded();
      await expect(bar).toBeVisible();
      if (width < 600) {
        await bar.getByTestId('approval-bar-allow').tap();
      } else {
        // 桌面：在输入框里按 Alt+Y
        await page.getByLabel('发送消息').click();
        await page.keyboard.press('Alt+KeyY');
      }
      await expect(bar.getByTestId('approval-bar-allow')).toHaveText('发送中…');
      // 共用状态：卡片同时显示发送中、按钮不可点；再点也不会重复提交
      await expect(card.getByTestId('approval-allow')).toBeDisabled();
      await expect(card.getByTestId('approval-deny')).toBeDisabled();
      await card.getByTestId('approval-deny').dispatchEvent('click');
      await bar.getByTestId('approval-bar-deny').dispatchEvent('click');
      releaseAnswer();
      await expect(bar.getByTestId('approval-bar-submitted')).toBeVisible();
      if (shots) await page.screenshot({ path: `${shots}/approval-bar-submitted-${width}.png` });
      await card.scrollIntoViewIfNeeded();
      await expect(card.getByTestId('approval-submitted')).toBeVisible();
      expect(answered).toBe(1);
      expect(decisions).toEqual(['allow']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  });
}
