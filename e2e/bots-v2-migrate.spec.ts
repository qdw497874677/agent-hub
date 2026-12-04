import { rmSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { headersOf, json, setupProject } from './bots-v2-helpers.ts';

test.afterAll(() => stopFakeWorker());

test('迁移：旧 Bot 在 v2 里出现，SOUL = 原描述，颜色与主人保留，旧 doc 不变', async ({ page, baseURL }) => {
  await loginByApi(page);
  const { root, projectId } = await setupProject(page, baseURL!, '旧 Bot 迁移');
  try {
    const h = await headersOf(page, baseURL!);
    const name = `old${Date.now().toString(36)}`;
    const old = await json<{ id: string }>(page.request.post(`/api/projects/${projectId}/agents`, { data: { name, displayName: '老审阅', color: 'rose', description: '审 PR，挑安全问题', agentId: FAKE_AGENT_ID }, headers: h }), 201);
    const before = await json<{ description: string }>(page.request.get(`/api/bots/${old.id}`));

    const list = await json<{ botId: string; handle: string; displayName: string; avatar: { color: string }; isOwner: boolean; firstRun: boolean }[]>(page.request.get('/api/v2/bots'));
    const migrated = list.find((b) => b.botId === old.id);
    expect(migrated).toMatchObject({ handle: name, displayName: '老审阅', avatar: { color: 'rose' }, isOwner: true, firstRun: false });
    const soul = await json<{ body: string; updatedBy: string; version: number }>(page.request.get(`/api/v2/bots/${old.id}/docs?path=SOUL.md`));
    expect(soul).toMatchObject({ body: '# 老审阅\n\n审 PR，挑安全问题\n', updatedBy: 'migration', version: 1 });
    // 旧私聊的入口已删（旧库里的私聊由 storage 单测覆盖迁移）。幂等：再列一次不会多出档案。
    await json(page.request.get('/api/v2/bots'));
    expect((await json<{ botId: string }[]>(page.request.get('/api/v2/bots'))).filter((b) => b.botId === old.id)).toHaveLength(1);
    expect((await json<{ description: string }>(page.request.get(`/api/bots/${old.id}`))).description).toBe(before.description);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
