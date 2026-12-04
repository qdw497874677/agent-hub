import { mkdirSync, rmSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { SHOTS, createBot, headersOf, json, say, setupProject, tool } from './bots-v2-helpers.ts';

test.afterAll(() => stopFakeWorker());
const b64 = (s: string) => Buffer.from(s).toString('base64url');
const result = (reply: string, name: string) => JSON.parse(reply.replace(`tool-result:${name}:`, '')) as { isError: boolean; text: string };
type Auto = { id: string; name: string; enabled: boolean; pausedReason: string | null; runsIn: string; summary: string; runs: { state: string }[] };
type Entry = { seq: number; event: { kind: string; text?: string; delta?: string; author?: { name?: string } } };

test('自动化：Bot 自己建 → 立即运行续在 Home Chat → 暂停后不跑；一次性提醒跑一次后删掉；界面', async ({ page, baseURL }) => {
  test.setTimeout(240_000);
  mkdirSync(SHOTS, { recursive: true });
  await loginByApi(page);
  const { root, projectId } = await setupProject(page, baseURL!, 'Bot v2 自动化');
  try {
    const bot = await createBot(page, baseURL!, projectId, { displayName: '值班' });
    const h = await headersOf(page, baseURL!);
    const opts = await say(page, baseURL!, bot.botId, tool('bot.trigger_options'));
    expect(result(opts.reply, 'bot.trigger_options').text).toContain('every');
    const home = opts.chatId;

    // Bot 在 Home Chat 里给自己建一个定时，续在这条对话里。
    const made = await say(page, baseURL!, bot.botId, tool('bot.automation.create', { name: '早报', prompt: `please-say:${b64('早报：CI 全绿')}`, trigger: { kind: 'every', everyMin: 1440 }, runsIn: `chat:${home}` }));
    const created = result(made.reply, 'bot.automation.create');
    expect(created.isError, created.text).toBe(false);
    const list = await json<Auto[]>(page.request.get(`/api/v2/bots/${bot.botId}/automations`));
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: '早报', enabled: true, runsIn: `chat:${home}`, summary: '每天 · 续在指定对话' });
    const id = list[0]!.id;

    // 立即运行：进 Home Chat，作者是「自动化 · 早报」，Bot 那一轮说了话；运行记成完成。
    await json(page.request.post(`/api/v2/bots/${bot.botId}/automations/${id}/run`, { data: {}, headers: h }), 202);
    await expect.poll(async () => {
      const out = await json<{ entries: Entry[] }>(page.request.get(`/api/v2/bots/${bot.botId}/chats/${home}/events?after=0`));
      const p = out.entries.find((e) => e.event.kind === 'prompt' && e.event.author?.name === '自动化 · 早报');
      return p ? out.entries.filter((e) => e.seq > p.seq && e.event.kind === 'text').map((e) => e.event.delta ?? '').join('') : '';
    }, { timeout: 60_000 }).toContain('早报：CI 全绿');
    await expect.poll(async () => (await json<Auto[]>(page.request.get(`/api/v2/bots/${bot.botId}/automations`)))[0]!.runs[0]?.state, { timeout: 30_000 }).toBe('done');

    // 暂停后不能运行。
    await json(page.request.patch(`/api/v2/bots/${bot.botId}/automations/${id}`, { data: { enabled: false }, headers: h }));
    expect((await page.request.post(`/api/v2/bots/${bot.botId}/automations/${id}/run`, { data: {}, headers: h })).status()).toBe(409);
    // 自动化那一轮不能改自动化（防自我复制）——在 Home Chat 里恢复（主人那一轮）可以。
    const resumed = await say(page, baseURL!, bot.botId, tool('bot.automation.resume', { id }));
    expect(result(resumed.reply, 'bot.automation.resume').isError).toBe(false);
    await json(page.request.patch(`/api/v2/bots/${bot.botId}/automations/${id}`, { data: { enabled: false }, headers: h }));

    // 一次性：3 秒后跑一次，每次新开对话；跑完就删掉。
    const once = await json<Auto>(page.request.post(`/api/v2/bots/${bot.botId}/automations`, { data: { name: '提醒发版', prompt: `please-say:${b64('该发版了')}`, trigger: { kind: 'once', at: Date.now() + 3_000 } }, headers: h }), 201);
    expect(once.summary).toMatch(/^一次 · /);
    await expect.poll(async () => (await json<{ kind: string; title: string | null }[]>(page.request.get(`/api/v2/bots/${bot.botId}/chats`))).some((c) => c.kind === 'automation' && (c.title ?? '').startsWith('提醒发版')), { timeout: 60_000 }).toBe(true);
    await expect.poll(async () => (await json<Auto[]>(page.request.get(`/api/v2/bots/${bot.botId}/automations`))).map((a) => a.name), { timeout: 60_000 }).toEqual(['早报']);

    // 界面：自动化区 1280 / 390。
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.goto(`/#/b/${bot.botId}/automations`);
    await expect(page.getByTestId('bot-automation')).toHaveCount(1);
    await expect(page.getByTestId('bot-automation-paused')).toHaveText('已暂停');
    await page.getByTestId('bot-automation-toggle').click();
    await expect(page.getByTestId('bot-automation')).toHaveAttribute('data-enabled', '1');
    await page.getByTestId('bot-automation-new').click();
    await page.getByTestId('bot-automation-name').fill('周报');
    await page.getByTestId('bot-automation-prompt').fill('汇总这周合并的 PR，发到 Home Chat');
    await page.getByTestId('bot-automation-submit').click();
    await expect(page.getByTestId('bot-automation')).toHaveCount(2);
    await page.screenshot({ path: `${SHOTS}/p4-automations-1280.png`, fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await expect(page.getByTestId('bot-automation')).toHaveCount(2);
    await page.screenshot({ path: `${SHOTS}/p4-automations-390.png`, fullPage: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
