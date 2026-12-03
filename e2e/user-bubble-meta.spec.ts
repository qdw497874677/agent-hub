import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { FAKE_AGENT_ID, ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';

/**
 * 用户气泡：气泡单独靠右一行，下面只有一行 meta（状态 + 操作）。
 * 「已排队 / 发送中 / 已送达」三个状态之间气泡不许横向或纵向跳位，也不许出现两个「⋯」。
 */
const SHOTS = process.env['BUBBLE_SHOTS'];
for (const width of [1280, 390]) {
  test(`用户气泡只有一行 meta，状态切换不跳位 (${width}px)`, async ({ browser, baseURL }) => {
    const context = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: width < 600, isMobile: width < 600, baseURL });
    const page = await context.newPage();
    const root = mkdtempSync(join(tmpdir(), 'ah-bubble-meta-'));
    const gate = join(root, 'startup');
    try {
      await loginByApi(page);
      const workerId = await ensureFakeWorker(page, baseURL!, FAKE_AGENT_ID, { agentArgs: ['--startup-gate', gate, '--gate-dir', root] });
      const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
      const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
      const post = async <T>(url: string, data: unknown): Promise<T> => {
        const response = await page.request.post(url, { data, headers });
        expect(response.ok(), await response.text()).toBe(true);
        return await response.json() as T;
      };
      const project = await post<{ id: string }>('/api/projects', { name: `bubble-${width}-${Date.now()}`, rootPath: root, workerId });
      const task = await post<{ id: string }>('/api/tasks', { projectId: project.id, title: '气泡排版' });
      const session = await post<{ id: string }>('/api/sessions/derive', { taskId: task.id, agentId: FAKE_AGENT_ID, model: '' });
      await page.goto(`/#/p/${project.id}/focus/${session.id}`);
      await expect(page.getByTestId('session-startup-status')).toHaveAttribute('data-state', 'starting');
      await page.getByLabel('发送消息').fill('你好');
      await page.getByRole('button', { name: /^(发送|排队发送)$/ }).click();

      const msg = page.getByTestId('msg-user').first();
      const bubble = msg.locator('div.bg-message').first();
      await expect(bubble).toContainText('你好');
      const frames: Array<{ right: number; top: number; height: number }> = [];
      const snap = async (name: string) => {
        const box = (await bubble.boundingBox())!;
        frames.push({ right: Math.round(box.x + box.width), top: Math.round(box.y), height: Math.round(box.height) });
        if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await msg.screenshot({ path: join(SHOTS, `${process.env['BUBBLE_TAG'] ?? 'run'}-${width}-${name}.png`) }); }
        // 整条消息里「⋯」最多一个
        expect((await msg.innerText()).split('⋯').length - 1, `${name}: ⋯ 个数`).toBeLessThanOrEqual(1);
        expect(await msg.getByTestId('message-actions-trigger').count(), `${name}: 触发器个数`).toBeLessThanOrEqual(1);
        if (process.env['BUBBLE_TAG'] !== 'before') expect(await msg.getByTestId('msg-user-meta').count(), `${name}: meta 行`).toBe(1);
      };
      await expect(page.getByTestId('delivery-note')).toContainText('已排队 · 等待运行时就绪');
      await snap('queued');
      // 气泡必须贴着消息列右缘（不再给「⋯」留右侧空位）
      const column = (await msg.boundingBox())!;
      expect(Math.abs(frames[0]!.right - Math.round(column.x + column.width))).toBeLessThanOrEqual(2);

      writeFileSync(`${gate}.go`, 'go\n');
      await expect.poll(async () => (await (await page.request.get(`/api/sessions/${session.id}/deliveries`)).json() as Array<{ state: string }>)[0]?.state).toBe('delivered');
      await expect(page.getByTestId('delivery-note')).toHaveCount(0);
      await snap('delivered');
      expect(frames[1]).toEqual(frames[0]);
    } finally {
      writeFileSync(`${gate}.go`, 'cleanup\n');
      await context.close();
      stopFakeWorker();
      rmSync(root, { force: true, recursive: true });
    }
  });
}
