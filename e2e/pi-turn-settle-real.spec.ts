import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { loginByApi } from './login.ts';
import { piModel } from './hub-model.ts';

/**
 * #288：真实 Pi 回合要有匹配的结束回执，下一条消息只投递一次。
 * Pi 在 agent_settled 后的 get_fork_messages 只是可选的分叉标识查询，不能挡住 keyed ended。
 * 要真 Pi + 真模型，只在 E2E_REAL=1 时跑。
 */
const REAL = process.env['E2E_REAL'] === '1';
type Entry = { seq?: number; event?: { kind?: string; text?: string; level?: string } };

test('真 Pi：首条回复 → 匹配的结束回执 → 下一条消息一次且仅一次', async ({ page, baseURL }) => {
  test.skip(!REAL, '只在 E2E_REAL=1 时跑');
  test.setTimeout(420_000);
  await loginByApi(page);
  const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
  const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
  const workers = (await (await page.request.get('/api/workers')).json()) as Array<{ agentIds: string[]; state: string }>;
  const agentId = workers.flatMap((worker) => (worker.state === 'online' ? worker.agentIds : [])).find((id) => id === 'pi');
  test.skip(!agentId, '没有在线的 pi');
  const dir = mkdtempSync(join(tmpdir(), 'e2e-pi-settle-'));
  const project = (await (await page.request.post('/api/projects', { data: { name: `e2e #288 ${Date.now().toString(36)}`, rootPath: dir }, headers })).json()) as { id: string };
  const task = (await (await page.request.post('/api/tasks', { data: { projectId: project.id, title: '#288 Pi 结束回执' }, headers })).json()) as { id: string };
  const derived = await page.request.post('/api/sessions/derive', { data: { taskId: task.id, agentId, model: piModel() }, headers });
  expect(derived.status(), await derived.text()).toBe(201);
  const { id } = (await derived.json()) as { id: string };

  const events = async () => (await (await page.request.get(`/api/sessions/${id}/events`)).json()) as Entry[];
  const count = (list: Entry[], kind: string) => list.filter((entry) => entry.event?.kind === kind).length;
  const send = async (text: string) => {
    const response = await page.request.post(`/api/sessions/${id}/prompt`, { data: { text }, headers });
    expect(response.status(), await response.text()).toBeLessThan(300);
  };

  await send('只回复一个字：一');
  await expect.poll(async () => count(await events(), 'ended'), { timeout: 180_000, intervals: [1000] }).toBe(1);
  const first = await events();
  const firstEnded = first.findIndex((entry) => entry.event?.kind === 'ended');
  expect(first.slice(0, firstEnded).some((entry) => entry.event?.kind === 'text'), '结束回执前有正文').toBe(true);

  await send('只回复一个字：二');
  await expect.poll(async () => count(await events(), 'ended'), { timeout: 180_000, intervals: [1000] }).toBe(2);
  // 再等一会儿：不能出现重发或多出来的回合
  await page.waitForTimeout(10_000);
  const all = await events();
  expect(count(all, 'prompt'), '两条消息各投递一次').toBe(2);
  expect(count(all, 'ended'), '每轮一个结束回执').toBe(2);
  const kinds = all.map((entry) => entry.event?.kind);
  const secondPrompt = kinds.lastIndexOf('prompt');
  expect(secondPrompt, '第二条消息在第一轮结束之后').toBeGreaterThan(firstEnded);
  expect(kinds.slice(secondPrompt).includes('text')).toBe(true);
  expect(JSON.stringify(all)).not.toContain('长时间无输出');
  const session = (await (await page.request.get(`/api/sessions/${id}`)).json()) as { status: string };
  expect(session.status).not.toBe('running');
  console.log('PI288', JSON.stringify(kinds));
});
