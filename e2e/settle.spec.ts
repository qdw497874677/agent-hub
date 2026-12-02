import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { loginByApi } from './login.ts';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';

/** #294：假 ACP 的门控目录：please-hold:<key> 让这一轮一直跑到测试写 .go。 */
const gate = mkdtempSync(join(tmpdir(), 'e2e-settle-gate-'));
test.afterAll(() => stopFakeWorker());

/**
 * I1 收起（docs/design/interaction-borrowing.md §1）：做完的会话移出活跃列表，随时能移回。
 * 这里走真路径——起一条会话、停掉、从会话「更多」菜单（session-more-trigger）里收起，再看画布卡片与侧栏的表现。
 */
async function setup(page: Page, baseURL: string) {
  await loginByApi(page);
  const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
  const headers = { origin: baseURL, 'x-hub-csrf': csrf };
  // 日常回归用确定性的假 ACP Worker，不依赖宿主机装没装 pi、也不调用真模型。
  const workerId = await ensureFakeWorker(page, baseURL ?? '', FAKE_AGENT_ID, { agentArgs: ['--gate-dir', gate] });
  const agentId = FAKE_AGENT_ID;
  const dir = mkdtempSync(join(tmpdir(), 'e2e-settle-'));
  const project = (await (
    await page.request.post('/api/projects', {
      data: { name: `e2e 收起 ${Date.now().toString(36)}`, rootPath: dir, workerId },
      headers
    })
  ).json()) as { id: string };
  const task = (await (
    await page.request.post('/api/tasks', { data: { projectId: project.id, title: '收起' }, headers })
  ).json()) as { id: string };
  const derived = await page.request.post('/api/sessions/derive', {
    data: { taskId: task.id, agentId, model: '' },
    headers
  });
  expect(derived.status(), await derived.text()).toBe(201);
  const { id } = (await derived.json()) as { id: string };
  const title = `收起-${Date.now().toString(36)}`;
  const renamed = await page.request.put(`/api/sessions/${id}/title`, { data: { title }, headers });
  expect(renamed.ok(), await renamed.text()).toBe(true);
  // 跑着的会话不允许收起：先停掉。
  const stopped = await page.request.post(`/api/sessions/${id}/interrupt`, { headers });
  expect(stopped.ok(), await stopped.text()).toBe(true);
  return { projectId: project.id, sessionId: id, title, headers };
}

test('收起：会话移出活跃列表，画布退到背景，能移回', async ({ page, baseURL }) => {
  const { projectId, sessionId, title, headers } = await setup(page, baseURL ?? '');

  await page.goto(`/#/p/${projectId}/focus/${sessionId}`);
  await page.getByTestId('session-more-trigger').click();
  await page.getByTestId('session-settle').click();
  // 服务端确实落库了
  await expect
    .poll(async () => {
      // `GET /api/sessions/:id` 不是 API（走 SPA 兜底），状态从画布投影里读。
      const canvas = (await (await page.request.get(`/api/projects/${projectId}/canvas`, { headers })).json()) as {
        sessions: { id: string; settledAt?: number | null }[];
      };
      return canvas.sessions.find((row) => row.id === sessionId)?.settledAt ?? null;
    })
    .not.toBeNull();

  // 画布上还在，但标记成已收起
  await page.goto(`/#/p/${projectId}/canvas`);
  const card = page.locator(`.react-flow__node-session[data-settled="true"]`).filter({ hasText: title });
  await expect(card).toHaveCount(1, { timeout: 20_000 });
  await expect(card.getByTestId('card-status')).toContainText('已收起');

  // 侧栏活跃列表里没有它，但「已收起 N」能展开
  const toggle = page.getByTestId('sidebar-settled-toggle');
  await expect(toggle).toContainText('已收起 1');
  await expect(page.getByRole('button', { name: new RegExp(title) })).toHaveCount(0);
  await toggle.click();
  await expect(page.getByRole('button', { name: new RegExp(title) })).toHaveCount(1);

  // 移回活跃列表
  await page.goto(`/#/p/${projectId}/focus/${sessionId}`);
  await page.getByTestId('session-more-trigger').click();
  await page.getByTestId('session-settle').click();
  await expect
    .poll(async () => {
      // `GET /api/sessions/:id` 不是 API（走 SPA 兜底），状态从画布投影里读。
      const canvas = (await (await page.request.get(`/api/projects/${projectId}/canvas`, { headers })).json()) as {
        sessions: { id: string; settledAt?: number | null }[];
      };
      return canvas.sessions.find((row) => row.id === sessionId)?.settledAt ?? null;
    })
    .toBeNull();
  await page.goto(`/#/p/${projectId}/canvas`);
  await expect(page.getByTestId('sidebar-settled-toggle')).toContainText('已收起 0');
});

test('跑着的会话收起会被拒，提示先停', async ({ page, baseURL }) => {
  await loginByApi(page);
  const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
  const headers = { origin: baseURL ?? '', 'x-hub-csrf': csrf };
  // 日常回归用确定性的假 ACP Worker，不依赖宿主机装没装 pi、也不调用真模型。
  const workerId = await ensureFakeWorker(page, baseURL ?? '', FAKE_AGENT_ID, { agentArgs: ['--gate-dir', gate] });
  const agentId = FAKE_AGENT_ID;
  const dir = mkdtempSync(join(tmpdir(), 'e2e-settle-busy-'));
  const project = (await (
    await page.request.post('/api/projects', { data: { name: `e2e 收起忙 ${Date.now().toString(36)}`, rootPath: dir, workerId }, headers })
  ).json()) as { id: string };
  const task = (await (await page.request.post('/api/tasks', { data: { projectId: project.id, title: '忙' }, headers })).json()) as { id: string };
  const derived = await page.request.post('/api/sessions/derive', { data: { taskId: task.id, agentId, model: '' }, headers });
  expect(derived.status(), await derived.text()).toBe(201);
  const { id } = (await derived.json()) as { id: string };
  // 让这一轮确定地「在跑」：假 agent 收到 please-hold 先写 started，等测试写 .go 才结束。
  const key = `busy-${id}`;
  const prompted = await page.request.post(`/api/sessions/${id}/prompt`, { data: { text: `please-hold:${key}` }, headers });
  expect(prompted.status(), await prompted.text()).toBe(202);
  await expect.poll(() => existsSync(join(gate, `hold-${key}.started`)), { timeout: 30_000 }).toBe(true);
  const busy = await page.request.post(`/api/sessions/${id}/settle`, { data: { settled: true }, headers });
  expect(busy.status()).toBe(409);
  expect(await busy.text()).toContain('先停止');
  // 放行后这一轮自然结束，收起就被接受：拒绝只因为「在跑」，不是别的原因。
  writeFileSync(join(gate, `hold-${key}.go`), '');
  await expect.poll(async () => (await page.request.post(`/api/sessions/${id}/settle`, { data: { settled: true }, headers })).status(), { timeout: 30_000 }).toBe(200);
});
