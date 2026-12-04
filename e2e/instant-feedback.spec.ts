import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';

const gate = mkdtempSync(join(tmpdir(), 'e2e-instant-feedback-'));
test.afterAll(() => { stopFakeWorker(); rmSync(gate, { recursive: true, force: true }); });
const shots = process.env['E2E_SCREENSHOTS'];

// 参照 t3code：点了就有反馈，焦点不乱跑。
for (const width of [1280, 390]) {
  test.describe(`即时反馈 ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: width < 600, isMobile: width < 600 });

    test('点中断立刻显示「正在中断…」，不能连点，结束后复原', async ({ page, baseURL }) => {
      const dir = mkdtempSync(join(tmpdir(), 'e2e-instant-feedback-proj-'));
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
        const project = await post('/api/projects', { name: `即时反馈 ${width} ${Date.now()}`, rootPath: dir, workerId }) as { id: string };
        const task = await post('/api/tasks', { projectId: project.id, title: '反馈' }) as { id: string };
        const session = await post('/api/sessions/derive', { taskId: task.id, agentId: FAKE_AGENT_ID, model: '' }) as { id: string };
        await page.goto(`/#/p/${project.id}/focus/${session.id}`);
        await post(`/api/sessions/${session.id}/prompt`, { text: `please-hold:f${width}`, briefing: false });
        const primary = page.getByTestId('composer-primary-action');
        await expect(primary).toHaveAttribute('aria-label', '中断');
        // 让中断请求在路上多停一会儿，看得见中间态
        let interrupts = 0;
        let release: () => void = () => {};
        const held = new Promise<void>((resolve) => { release = resolve; });
        await page.route(`**/api/sessions/${session.id}/interrupt`, async (route) => {
          interrupts += 1;
          await held;
          await route.continue();
        });
        const started = Date.now();
        if (width < 600) await primary.tap(); else await primary.click();
        await expect(primary).toHaveAttribute('aria-label', '正在中断…', { timeout: 300 });
        expect(Date.now() - started).toBeLessThan(1000);
        await expect(primary).toBeDisabled();
        await expect(primary).toHaveAttribute('aria-busy', 'true');
        if (shots) await page.screenshot({ path: `${shots}/stopping-${width}.png` });
        await primary.click({ force: true }).catch(() => {});
        expect(interrupts).toBe(1);
        release();
        writeFileSync(join(gate, `hold-f${width}.go`), '');
        await expect(primary).toHaveAttribute('aria-label', '发送', { timeout: 20_000 });
        await expect(primary).not.toHaveAttribute('aria-busy', 'true');
        expect(interrupts).toBe(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}

test('模型选择器刚关掉就开命令面板：焦点留在搜索框', async ({ page, baseURL }) => {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-instant-palette-'));
  try {
    await page.setViewportSize({ width: 1280, height: 844 });
    await loginByApi(page);
    const workerId = await ensureFakeWorker(page, baseURL!, FAKE_AGENT_ID, { agentArgs: ['--gate-dir', gate] });
    const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')!.value;
    const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
    const post = async (url: string, data: object) => {
      const response = await page.request.post(url, { data, headers });
      expect(response.ok(), await response.text()).toBe(true);
      return response.json();
    };
    const project = await post('/api/projects', { name: `面板焦点 ${Date.now()}`, rootPath: dir, workerId }) as { id: string };
    const task = await post('/api/tasks', { projectId: project.id, title: '面板' }) as { id: string };
    const session = await post('/api/sessions/derive', { taskId: task.id, agentId: FAKE_AGENT_ID, model: '' }) as { id: string };
    await page.goto(`/#/p/${project.id}/focus/${session.id}`);
    await page.getByTestId('session-model-trigger').click();
    await expect(page.getByTestId('session-model-picker')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Control+k');
    const search = page.getByLabel('搜索任务或会话');
    await expect(search).toBeVisible();
    await page.waitForTimeout(700);
    await expect(search).toBeFocused();
    await page.keyboard.type('面板');
    await expect(search).toHaveValue('面板');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
