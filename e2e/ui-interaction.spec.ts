/**
 * 交互回归（UI 审计 P0）：
 * - 派生对话框：模型框显示的东西和真正的状态一致——不替人选模型，也不显示一个「看起来选了、其实没选」的模型。
 *   这条测试故意 **不** 去重新选模型（老的 worktree.spec 之所以没发现，就是因为它先选了一遍）。
 * - 模态框焦点：打开时焦点进框，Tab 不出框，Esc 关掉，焦点还给打开它的按钮。
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';

test.afterAll(() => stopFakeWorker());

async function setup(page: Page, baseURL: string, dir: string, agentId?: string) {
  await loginByApi(page);
  const workerId = agentId ? await ensureFakeWorker(page, baseURL, agentId) : undefined;
  const csrf = (await page.context().cookies()).find((c) => c.name === 'hub_csrf')?.value ?? '';
  const headers = { origin: baseURL, 'x-hub-csrf': csrf };
  const created = await page.request.post('/api/projects', { data: { name: `e2e 交互 ${Date.now().toString(36)}`, rootPath: dir, workerId }, headers });
  expect(created.ok(), await created.text()).toBe(true);
  const project = await created.json() as { id: string };
  await page.request.post('/api/tasks', { data: { projectId: project.id, title: '交互回归' }, headers });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/#/p/${project.id}/canvas`);
  const plus = page.locator('.react-flow__node-task').filter({ hasText: '交互回归' }).getByRole('button', { name: '＋ 会话' });
  await expect(plus).toBeVisible();
  return { plus, workerId };
}

const inDialog = (page: Page) => page.evaluate(() => (document.activeElement?.closest('[role="dialog"]') ?? null) !== null);

test('模态框：焦点进框、Tab 不出框、Esc 关掉、焦点回到「＋ 会话」', async ({ page, baseURL }) => {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-ui-focus-'));
  try {
    const { plus } = await setup(page, baseURL!, dir);
    await plus.click();
    const dialog = page.getByRole('dialog', { name: '开始会话' });
    await expect(dialog).toBeVisible();
    await expect.poll(() => inDialog(page)).toBe(true);
    for (let i = 0; i < 25; i++) {
      await page.keyboard.press(i % 7 === 6 ? 'Shift+Tab' : 'Tab');
      expect(await inDialog(page), `第 ${i + 1} 下 Tab 焦点跑出了对话框`).toBe(true);
    }
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(plus).toBeFocused();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('派生对话框：不重新选模型，模型框显示与「开始」是否可用一致', async ({ page, baseURL }) => {
  test.setTimeout(90_000);
  const dir = mkdtempSync(join(tmpdir(), 'e2e-ui-derive-'));
  try {
    const agentId = `derive-default-${randomUUID().slice(0, 8)}`;
    const { plus, workerId } = await setup(page, baseURL!, dir, agentId);
    const response = await page.request.get('/api/workers');
    expect(response.ok(), await response.text()).toBe(true);
    const workers = await response.json() as Array<{ workerId: string; label: string }>;
    const worker = workers.find((candidate) => candidate.workerId === workerId);
    expect(worker).toBeDefined();

    await plus.click();
    const dialog = page.getByRole('dialog', { name: '开始会话' });
    await expect(dialog).toBeVisible();
    const agent = dialog.locator('#derive-agent');
    if (!(await agent.isVisible())) await dialog.getByTestId('derive-agent-section').getByRole('button', { name: /agent 与模型/ }).click();
    await agent.selectOption(agentId);
    // 唯一兼容机器会自动选中，重复运行时不依赖前一个用例留下的机器。
    await expect(dialog.getByTestId('derive-workspace-region').getByText(worker!.label, { exact: true })).toBeVisible();
    // 不准备仓库的夹具用空目录；此后不点模型框。
    await dialog.getByTestId('ws-new-empty').click();
    const model = dialog.locator('#derive-model');
    await expect(model).toBeEnabled(); // 已读到假 ACP 的模型列表
    const start = dialog.getByRole('button', { name: '开始', exact: true });
    // 假 ACP 枚举了模型，但没发布某个具体的默认模型 ID。
    // 允许用运行时的默认值开始，不能把目录里的第一项画成已选。
    await expect(model).toHaveAccessibleName('模型：用 agent 自己的默认');
    await expect(start).toBeEnabled();
    await expect(dialog.getByTestId('derive-start-hint')).toHaveCount(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
