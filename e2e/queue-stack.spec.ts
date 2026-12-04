import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { expectDraft } from './composer-draft.ts';

const gate = mkdtempSync(join(tmpdir(), 'e2e-queue-stack-'));
test.afterAll(() => { stopFakeWorker(); rmSync(gate, { recursive: true, force: true }); });
const shots = process.env['E2E_SCREENSHOTS'];

const press = (width: number, target: Locator) => (width < 600 ? target.tap() : target.click());
const stackTexts = (page: Page) => page.getByTestId('queued-item').locator('.line-clamp-2').allInnerTexts();

// 设计 01：排队的消息在输入框上方一摞；改 = 原位替换（顺序不变），✕ 撤回，队首「中断并发送」。
for (const width of [1280, 390]) {
  test.describe(`排队消息在输入框上方 ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: width < 600, isMobile: width < 600 });

    test('改第 2 条顺序不变、草稿收起再放回；✕ 撤回；中断并发送让队首成为下一轮', async ({ page, baseURL }) => {
      const dir = mkdtempSync(join(tmpdir(), 'e2e-queue-stack-proj-'));
      try {
        await loginByApi(page);
        const workerId = await ensureFakeWorker(page, baseURL!, FAKE_AGENT_ID, { agentArgs: ['--gate-dir', gate, '--honor-cancel'] });
        const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')!.value;
        const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
        const post = async (url: string, data: object) => {
          const response = await page.request.post(url, { data, headers });
          expect(response.ok(), await response.text()).toBe(true);
          return response.json();
        };
        const project = await post('/api/projects', { name: `排队摞 ${width} ${Date.now()}`, rootPath: dir, workerId }) as { id: string };
        const task = await post('/api/tasks', { projectId: project.id, title: '排队' }) as { id: string };
        const session = await post('/api/sessions/derive', { taskId: task.id, agentId: FAKE_AGENT_ID, model: '' }) as { id: string };
        await page.goto(`/#/p/${project.id}/focus/${session.id}`);
        await post(`/api/sessions/${session.id}/prompt`, { text: `please-hold:s${width}`, briefing: false });
        await expect(page.getByTestId('composer-primary-action')).toHaveAttribute('aria-label', '中断');
        for (const text of ['排队第一句', '排队第二句', '排队第三句']) await post(`/api/sessions/${session.id}/prompt`, { text, briefing: false });

        const stack = page.getByTestId('queued-stack');
        const toggle = page.getByTestId('queued-stack-toggle');
        await expect(toggle).toContainText('排队中 3 条');
        if (width < 600) {
          // 手机默认收起
          await expect(toggle).toHaveAttribute('aria-expanded', 'false');
          await expect(page.getByTestId('queued-item')).toHaveCount(0);
          await toggle.tap();
        }
        await expect(page.getByTestId('queued-item')).toHaveCount(3);
        expect(await stackTexts(page)).toEqual(['排队第一句', '排队第二句', '排队第三句']);
        // 时间线里不再画排队气泡
        await expect(page.getByTestId('msg-user').filter({ hasText: '排队第' })).toHaveCount(0);
        const items = page.getByTestId('queued-item');
        await expect(items.nth(0).getByTestId('queued-promote')).toBeVisible();
        await expect(items.nth(1).getByTestId('queued-promote')).toHaveCount(0);
        if (width < 600) {
          const box = await items.nth(0).getByTestId('queued-edit').boundingBox();
          expect(box!.height).toBeGreaterThanOrEqual(44);
        }

        // 手上有草稿时改第 2 条：草稿先收起来，原文进输入框
        const draft = page.getByLabel('发送消息');
        await draft.click();
        await page.keyboard.type('手上的草稿');
        await expectDraft(draft, '手上的草稿');
        await press(width, items.nth(1).getByTestId('queued-edit'));
        await expect(items.nth(1)).toHaveAttribute('data-editing', 'true');
        await expect(items.nth(1)).toContainText('编辑中');
        await expectDraft(draft, '排队第二句');
        await expect(page.getByTestId('composer-save')).toBeVisible();
        await draft.click();
        await page.keyboard.press('End');
        await page.keyboard.type('（改过）');
        if (shots) await page.screenshot({ path: `${shots}/queue-stack-editing-${width}.png` });
        if (width < 600) await page.getByTestId('composer-save').tap(); else await page.keyboard.press('Control+Enter');
        await expect(items.nth(1)).not.toHaveAttribute('data-editing', 'true');
        await expect.poll(() => stackTexts(page)).toEqual(['排队第一句', '排队第二句（改过）', '排队第三句']);
        await expectDraft(draft, '手上的草稿');
        await expect(page.getByTestId('composer-save')).toHaveCount(0);

        if (width >= 600) {
          // Alt+↑ 进入「改最后一条」，Esc 取消，草稿原样回来
          await draft.click();
          await page.keyboard.press('Alt+ArrowUp');
          await expect(items.nth(2)).toHaveAttribute('data-editing', 'true');
          await expectDraft(draft, '排队第三句');
          await page.keyboard.press('Escape');
          await expect(items.nth(2)).not.toHaveAttribute('data-editing', 'true');
          await expectDraft(draft, '手上的草稿');
        }

        // ✕ 撤回第 3 条：从摞里消失，时间线里也没有
        await press(width, items.nth(2).getByTestId('queued-remove'));
        await expect(items).toHaveCount(2);
        await expect(page.getByTestId('msg-user').filter({ hasText: '排队第三句' })).toHaveCount(0);
        if (shots) await page.screenshot({ path: `${shots}/queue-stack-${width}.png` });

        // 中断并发送：点一下变确认，再点才中断；被中断的那一轮收尾后，队首成为下一轮
        const promote = items.nth(0).getByTestId('queued-promote');
        await press(width, promote);
        await expect(promote).toHaveText('确定中断？');
        await press(width, promote);
        await expect(page.getByText(`hold:s${width} 已中断`)).toBeVisible({ timeout: 20_000 });
        await expect(stack).toHaveCount(0, { timeout: 20_000 });
        const users = page.getByTestId('msg-user');
        await expect(users.filter({ hasText: '排队第一句' })).toBeVisible();
        await expect(users.filter({ hasText: '排队第二句（改过）' })).toBeVisible({ timeout: 20_000 });
        const order = await users.allInnerTexts();
        const at = (text: string) => order.findIndex((value) => value.includes(text));
        expect(at(`please-hold:s${width}`)).toBeLessThan(at('排队第一句'));
        // 送达后从上一轮结束的地方开始：排在被中断那一轮的回答之后
        const page1 = await page.locator('body').innerText();
        expect(page1.indexOf(`hold:s${width} 已中断`)).toBeLessThan(page1.indexOf('排队第一句'));
        expect(at('排队第一句')).toBeLessThan(at('排队第二句（改过）'));
        expect(at('排队第二句')).toBe(at('排队第二句（改过）'));
        await expect(page.getByTestId('composer-primary-action')).not.toHaveAttribute('aria-label', '中断', { timeout: 20_000 });
        if (shots) await page.screenshot({ path: `${shots}/queue-stack-done-${width}.png` });
      } finally {
        writeFileSync(join(gate, `hold-s${width}.go`), '');
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}
