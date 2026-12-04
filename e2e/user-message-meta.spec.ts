import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { FAKE_AGENT_ID, ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { expectDraft } from './composer-draft.ts';
import { loginByApi } from './login.ts';

const shots = process.env['E2E_SCREENSHOTS'];

/** 用户气泡：启动中排队（在输入框上方的排队区）→ 送达进时间线，只有一组消息操作，操作在气泡下面。 */
for (const width of [1280, 390]) {
  test.describe(`用户消息元信息行 ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: width < 600, isMobile: width < 600 });

    test('排队到送达：气泡不位移，只有一个操作入口', async ({ page, baseURL }) => {
      const root = mkdtempSync(join(tmpdir(), 'ah-msg-meta-'));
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
        const project = await post<{ id: string }>('/api/projects', { name: `msg-meta-${width}-${Date.now()}`, rootPath: root, workerId });
        const task = await post<{ id: string }>('/api/tasks', { projectId: project.id, title: '消息元信息行' });
        const session = await post<{ id: string }>('/api/sessions/derive', { taskId: task.id, agentId: FAKE_AGENT_ID, model: '' });
        await page.goto(`/#/p/${project.id}/focus/${session.id}`);
        await expect.poll(async () => (await (await page.request.get(`/api/sessions/${session.id}/startup`)).json()).state).toBe('starting');
        await expect(page.getByTestId('session-startup-status')).toHaveCount(0);
        const composer = page.getByLabel('发送消息');
        await composer.fill('你好');
        await page.getByRole('button', { name: /^(发送|排队发送)$/ }).click();
        await expectDraft(composer, '');

        const user = page.getByRole('log', { name: '会话记录' }).getByTestId('msg-user').filter({ hasText: '你好' });
        const bubble = user.locator('div.rounded-\\[18px\\]');
        const xs: number[] = [];
        const measure = async (label: string) => {
          const box = await bubble.boundingBox();
          expect(box, label).not.toBeNull();
          xs.push(Math.round((box!.x + box!.width) * 10) / 10);
          // 只有一个操作入口：触屏一个「⋯」，桌面一组复制+引用，不会出现第二个
          const triggers = await user.getByTestId('message-actions-trigger').count();
          const groups = await user.getByTestId('message-actions').count();
          expect.soft(groups, label).toBe(1);
          if (width < 600) expect.soft(triggers, label).toBe(1);
          else expect.soft(await user.getByTestId('message-copy').count(), label).toBeLessThanOrEqual(1); // 排队中的消息暂不能复制，但绝不出现第二组
          // 操作在气泡下面，不在气泡右侧
          const actions = groups > 0 ? await user.getByTestId('message-actions').boundingBox() : null;
          expect.soft(actions, label).not.toBeNull();
          if (actions) expect.soft(actions.y, label).toBeGreaterThanOrEqual(box!.y + box!.height - 1);
        };

        // 设计 01：排队中的消息在输入框上方的排队区，时间线里不画；送达后才进时间线（只画一次，不会从排队位置跳过去）。
        const toggle = page.getByTestId('queued-stack-toggle');
        await expect(toggle).toContainText('排队中 1 条');
        if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
        await expect(page.getByTestId('queued-item').filter({ hasText: '你好' })).toBeVisible();
        await expect(page.getByTestId('queued-stack-note')).toContainText('等待运行时就绪');
        await expect(user).toHaveCount(0);
        if (shots) { mkdirSync(shots, { recursive: true }); await page.screenshot({ path: join(shots, `msg-queued-${width}.png`) }); }
        writeFileSync(`${gate}.go`, 'go\n');
        await expect(page.getByTestId('queued-item')).toHaveCount(0);
        await expect(user).toHaveCount(1);
        await expect(user.getByTestId('delivery-note')).toHaveCount(0);
        await measure('delivered');
        if (width >= 600) expect(await user.getByTestId('message-copy').count()).toBe(1);
        if (shots) await page.screenshot({ path: join(shots, `msg-delivered-${width}.png`) });
        // 第二条起带「从这里重来」：触屏收进同一个「⋯」菜单，桌面是同一行第三个图标；不再有单独的第二个入口
        await composer.fill('第二句');
        await page.getByRole('button', { name: /^(发送|排队发送)$/ }).click();
        const second = page.getByRole('log', { name: '会话记录' }).getByTestId('msg-user').filter({ hasText: '第二句' });
        await expect(second.getByTestId('message-actions')).toHaveCount(1);
        await expect(second.getByTestId('msg-menu')).toHaveCount(0);
        if (width < 600) {
          await expect(second.getByTestId('message-actions-trigger')).toHaveCount(1);
          await second.getByTestId('message-actions-trigger').tap();
          await expect(page.getByTestId('msg-rewind')).toBeVisible();
        } else {
          await expect(second.getByTestId('msg-rewind')).toHaveCount(1);
        }
      } finally {
        writeFileSync(`${gate}.go`, 'cleanup\n');
        stopFakeWorker();
        rmSync(root, { force: true, recursive: true });
      }
    });
  });
}
