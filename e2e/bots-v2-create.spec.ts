import { mkdirSync, rmSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { SHOTS, json, setupProject, type BotView } from './bots-v2-helpers.ts';

test.afterAll(() => stopFakeWorker());

test('界面建 Bot：填表 → 落到 Home → 首次运行卡 → 发消息 → 收到回复；侧栏有这个 Bot', async ({ page, baseURL }) => {
  mkdirSync(SHOTS, { recursive: true });
  await page.setViewportSize({ width: 1280, height: 860 });
  await loginByApi(page);
  const { root, projectId } = await setupProject(page, baseURL!, 'Bot v2 建');
  try {
    // 旧入口 #/bots 在 flag 打开时让位给 #/b。
    await page.goto('/#/bots');
    await expect(page).toHaveURL(/#\/b(\/|$)/);
    await page.goto('/#/b/new');
    const handle = `ui${Date.now().toString(36)}`;
    await page.getByTestId('bot-create-name').fill('小盯');
    await page.getByTestId('bot-create-handle').fill(handle);
    await page.getByTestId('bot-create-purpose').fill('盯 CI，红了告诉我');
    await page.getByTestId('bot-create-project').selectOption(projectId);
    await expect(page.getByTestId('bot-create-runtime')).toBeEnabled();
    await page.getByTestId('bot-create-runtime').selectOption('fakeacp');
    await page.screenshot({ path: `${SHOTS}/p1-create-1280.png`, fullPage: true });
    await page.getByTestId('bot-create-submit').click();

    await expect(page).toHaveURL(/#\/b\/[^/]+$/);
    await expect(page.getByTestId('bot-first-run')).toBeVisible();
    const createdId = decodeURIComponent(/#\/b\/([^/]+)$/.exec(page.url())![1]!);
    await expect(page.locator(`[data-testid="sidebar-bot"][data-bot-id="${createdId}"]`)).toContainText('小盯');
    await page.getByTestId('bot-composer').fill('你好');
    await page.getByTestId('bot-send').click();
    await expect(page.getByTestId('bot-chat-you').last()).toContainText('你好');
    await expect(page.getByTestId('bot-chat-bot').last()).not.toBeEmpty({ timeout: 30_000 });
    await expect(page.getByTestId('bot-chat-you').last()).not.toContainText('bot-context');
    await page.screenshot({ path: `${SHOTS}/p1-home-1280.png`, fullPage: true });

    const list = await json<{ botId: string; handle: string }[]>(page.request.get('/api/v2/bots'));
    const bot = list.find((b) => b.handle === handle)!;
    const view = await json<BotView>(page.request.get(`/api/v2/bots/${bot.botId}`));
    expect(view.home.ok).toBe(true);

    await page.goto(`/#/b/${bot.botId}/settings/soul`);
    await expect(page.getByText('SOUL.md').first()).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/p1-settings-1280.png`, fullPage: true });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/#/b/${bot.botId}`);
    await expect(page.getByTestId('bot-composer')).toBeVisible();
    await expect(page.getByTestId('bot-chat-bot').last()).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/p1-home-390.png`, fullPage: true });
    await page.goto('/#/b/new');
    await expect(page.getByTestId('bot-create-name')).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/p1-create-390.png`, fullPage: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
