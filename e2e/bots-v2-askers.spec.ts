import { rmSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { createBot, headersOf, invite, json, say, setupProject, tool, type BotView } from './bots-v2-helpers.ts';

test.afterAll(() => stopFakeWorker());

test('谁能问：名单外被拒并进主人的「等你」；同意后能问、强制审批、不能改 SOUL；移出后再被拒', async ({ page, baseURL, browser }) => {
  await loginByApi(page);
  const { root, projectId } = await setupProject(page, baseURL!);
  const member = await invite(page, browser, 'asker');
  try {
    const bot = await createBot(page, baseURL!, projectId);
    await say(page, baseURL!, bot.botId, 'please-show-preamble');
    const mh = await headersOf(member.page, baseURL!);
    const listed = await json<{ botId: string; canAsk: boolean }[]>(member.page.request.get('/api/v2/bots'));
    expect(listed.find((b) => b.botId === bot.botId)?.canAsk).toBe(false);
    const refused = await member.page.request.post(`/api/v2/bots/${bot.botId}/messages`, { data: { requestId: 'm1', text: '帮我看下 CI' }, headers: mh });
    expect(refused.status()).toBe(403);
    expect(await refused.text()).toContain('提问名单');
    const needs = await json<{ kind: string; id: string; botId: string; text: string }[]>(page.request.get('/api/v2/needs-you'));
    const request = needs.find((n) => n.kind === 'asker-request' && n.botId === bot.botId);
    expect(request?.text).toBe('帮我看下 CI');
    // 别人看不到主人的「等你」，也不能自己批准。
    expect((await json<unknown[]>(member.page.request.get('/api/v2/needs-you'))).length).toBe(0);
    expect((await member.page.request.post(`/api/v2/bots/${bot.botId}/asker-requests/${request!.id}`, { data: { approve: true }, headers: mh })).status()).toBe(403);
    await json(page.request.post(`/api/v2/bots/${bot.botId}/asker-requests/${request!.id}`, { data: { approve: true }, headers: await headersOf(page, baseURL!) }));
    const view = await json<BotView>(page.request.get(`/api/v2/bots/${bot.botId}`));
    expect(view.askers.map((a) => a.subject)).toEqual([member.id]);
    expect(view.permission).toEqual({ mode: 'ask', locked: true });
    // 名单里有人时，不能把权限改成自动执行。
    expect((await page.request.patch(`/api/v2/bots/${bot.botId}`, { data: { options: { mode: 'bypassPermissions' } }, headers: await headersOf(page, baseURL!) })).status()).toBe(409);

    const asked = await say(member.page, baseURL!, bot.botId, 'please-show-preamble');
    expect(asked.reply).toContain('## 这次的来源');
    const ownerChats = await json<{ id: string }[]>(page.request.get(`/api/v2/bots/${bot.botId}/chats`));
    expect(ownerChats.map((c) => c.id)).toContain(asked.chatId);
    const memberChats = await json<{ id: string }[]>(member.page.request.get(`/api/v2/bots/${bot.botId}/chats`));
    expect(memberChats.map((c) => c.id)).toEqual([asked.chatId]);
    const ownerHome = ownerChats.find((c) => c.id !== asked.chatId)!.id;
    expect((await member.page.request.get(`/api/v2/bots/${bot.botId}/chats/${ownerHome}/events`)).status()).toBe(404);
    const soul = await say(member.page, baseURL!, bot.botId, tool('bot.soul.update', { body: '被改了', reason: 'x' }));
    expect(JSON.parse(soul.reply.replace('tool-result:bot.soul.update:', '')).isError).toBe(true);
    expect((await json<{ body: string }>(page.request.get(`/api/v2/bots/${bot.botId}/docs?path=SOUL.md`))).body).not.toBe('被改了');
    expect((await member.page.request.get(`/api/v2/bots/${bot.botId}/docs?path=SOUL.md`)).status()).toBe(403);

    await json(page.request.delete(`/api/v2/bots/${bot.botId}/askers/user/${member.id}`, { headers: await headersOf(page, baseURL!) }));
    expect((await member.page.request.post(`/api/v2/bots/${bot.botId}/messages`, { data: { requestId: 'm9', text: '还在吗' }, headers: mh })).status()).toBe(403);
    expect((await json<BotView>(page.request.get(`/api/v2/bots/${bot.botId}`))).permission.locked).toBe(false);
  } finally {
    await member.context.close();
    rmSync(root, { recursive: true, force: true });
  }
});
