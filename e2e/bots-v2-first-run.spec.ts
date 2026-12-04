import { rmSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { createBot, headersOf, json, say, setupProject, tool, type BotView } from './bots-v2-helpers.ts';

test.afterAll(() => stopFakeWorker());

test('首次运行：preamble 顺序 → bot.soul.update 写 SOUL → 记忆 → 新对话重读 SOUL 和 MEMORY', async ({ page, baseURL }) => {
  await loginByApi(page);
  const { root, projectId } = await setupProject(page, baseURL!);
  try {
    const bot = await createBot(page, baseURL!, projectId);
    expect(bot.firstRun).toBe(true);
    const first = await say(page, baseURL!, bot.botId, 'please-show-preamble');
    const pre = JSON.parse(first.reply.replace(/^preamble:/, '')) as { heads: string[]; soul: string; memory: boolean };
    expect(pre.heads).toEqual(['## 工具', '## 规则', '## 你是谁', '## SOUL.md', '## MEMORY.md', '## 这次的来源', '## 首次运行']);
    expect(pre.soul).toContain('盯 CI，红了告诉我');
    expect(pre.memory).toBe(true);

    const soul = '盯 CI 的 Bot。\n\n## 怎么干活\n- 每天早上看一次 master 的检查';
    const wrote = await say(page, baseURL!, bot.botId, tool('bot.soul.update', { body: soul, reason: '首次运行' }));
    expect(wrote.reply).toMatch(/^tool-result:bot\.soul\.update:/);
    expect(JSON.parse(wrote.reply.replace('tool-result:bot.soul.update:', '')).isError).toBe(false);
    const after = await json<BotView>(page.request.get(`/api/v2/bots/${bot.botId}`));
    expect(after.firstRun).toBe(false);
    const doc = await json<{ body: string; version: number; updatedBy: string }>(page.request.get(`/api/v2/bots/${bot.botId}/docs?path=SOUL.md`));
    expect(doc.body).toBe(soul);
    expect(doc.updatedBy).toMatch(/^bot:/);

    const mem = await say(page, baseURL!, bot.botId, tool('bot.memory.add', { line: '主人喜欢简短的中文回复' }));
    expect(JSON.parse(mem.reply.replace('tool-result:bot.memory.add:', '')).isError).toBe(false);
    const secret = await say(page, baseURL!, bot.botId, tool('bot.memory.add', { line: 'token = ghp_abcdefghijklmnopqrstuvwxyz0123' }));
    expect(JSON.parse(secret.reply.replace('tool-result:bot.memory.add:', '')).isError).toBe(true);
    const self = await say(page, baseURL!, bot.botId, tool('bot.self'));
    expect(self.reply).toContain(bot.handle);

    // 新对话：归档当前 Home Chat，下一条进新会话，重新注入（不再有首次运行段）。
    const fresh = await say(page, baseURL!, bot.botId, tool('bot.new_chat'));
    expect(JSON.parse(fresh.reply.replace('tool-result:bot.new_chat:', '')).isError).toBe(false);
    const next = await say(page, baseURL!, bot.botId, 'please-show-preamble');
    expect(next.chatId).not.toBe(first.chatId);
    expect(next.receipt.sessionId).not.toBe(first.receipt.sessionId);
    const again = JSON.parse(next.reply.replace(/^preamble:/, '')) as { heads: string[]; soul: string };
    expect(again.heads).not.toContain('## 首次运行');
    expect(again.soul).toContain('## 怎么干活');
    const memory = await json<{ body: string }>(page.request.get(`/api/v2/bots/${bot.botId}/docs?path=MEMORY.md`));
    expect(memory.body).toContain('主人喜欢简短的中文回复');
    expect(memory.body).not.toContain('ghp_');
    const chats = await json<{ id: string; archivedAt: number | null }[]>(page.request.get(`/api/v2/bots/${bot.botId}/chats`));
    expect(chats.filter((c) => c.archivedAt === null).map((c) => c.id)).toEqual([next.chatId]);
    // Home Chat 的会话不能绕过 v2 入口直接 prompt。
    expect((await page.request.post(`/api/sessions/${next.receipt.sessionId}/prompt`, { data: { text: 'bypass' }, headers: await headersOf(page, baseURL!) })).status()).toBe(403);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
