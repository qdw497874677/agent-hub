import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';

test.afterAll(() => stopFakeWorker());

/**
 * 批准卡（ADR 0023）：运行时要批准时对话里出一张「允许 / 拒绝」卡，手机上按钮整行、≥44px。
 * 真 worker（假 agent）不会要批准：跑一轮真的，再把历史接口里插一条 approval(request)。
 * 服务端只认事件流里还开着的请求——直接调接口回答一个不存在的请求要 409。
 */
test('批准卡：显示、手机尺寸、点允许发出回答；不存在的请求 409', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginByApi(page);
  const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
  const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
  const workerId = await ensureFakeWorker(page, baseURL!);
  const dir = mkdtempSync(join(tmpdir(), 'e2e-approval-'));
  const project = (await (await page.request.post('/api/projects', { data: { name: `e2e 批准 ${Date.now().toString(36)}`, rootPath: dir, workerId }, headers })).json()) as { id: string };
  const task = (await (await page.request.post('/api/tasks', { data: { projectId: project.id, title: '批准' }, headers })).json()) as { id: string };
  const derived = await page.request.post('/api/sessions/derive', { data: { taskId: task.id, agentId: FAKE_AGENT_ID, model: '' }, headers });
  expect(derived.status(), await derived.text()).toBe(201);
  const { id } = (await derived.json()) as { id: string };
  const sent = await page.request.post(`/api/sessions/${id}/prompt`, { data: { text: '你好', attachments: [] }, headers });
  expect(sent.ok(), await sent.text()).toBe(true);
  await expect
    .poll(async () => ((await (await page.request.get(`/api/sessions/${id}/events`)).json()) as Array<{ event?: { kind?: string } }>).some((entry) => entry.event?.kind === 'ended'), { timeout: 30_000 })
    .toBe(true);

  const missing = await page.request.post(`/api/sessions/${id}/approvals/nope`, { data: { decision: 'allow' }, headers });
  expect(missing.status()).toBe(409);
  const bad = await page.request.post(`/api/sessions/${id}/approvals/nope`, { data: { decision: 'always' }, headers });
  expect(bad.status()).toBe(400);

  let ackSubmitted = false;
  let journalResolved = false;
  await page.route(`**/api/sessions/${id}/events**`, async (route) => {
    const response = await route.fetch();
    const entries = (await response.json()) as Array<{ seq: number; at?: number; event?: Record<string, unknown> }>;
    const last = entries[entries.length - 1]!;
    const thinking = { kind: 'thinking', delta: '先确认是否可以清理。' };
    const request = { kind: 'approval', phase: 'request', id: 'run_x:req_1', title: 'rm -rf build/', expiresAt: Date.now() + 120_000 };
    // 202 回执和 journal 里的 resolved 分开控制：刷新时只认后者。
    const resolved = { kind: 'approval', phase: 'resolved', id: 'run_x:req_1', decision: 'deny', by: 'runtime', author: { id: 'e2e', name: '运行时' } };
    const question = { kind: 'tool_call', name: 'AskUserQuestion', input: JSON.stringify({ question: '用 A 还是 B？', options: [{ label: 'A' }, { label: 'B' }] }) };
    const malformed = { kind: 'tool_call', name: 'AskUserQuestion', input: 'RAW_QUESTION_SHOULD_NOT_RENDER' };
    // 真正的 journal 序号是连续的；不注入 resolved 时也不能留洞。
    const injected = [thinking, request, ...(journalResolved ? [resolved] : []), question, malformed];
    await route.fulfill({ response, json: [...entries, ...injected.map((event, index) => ({ ...last, seq: last.seq + index + 1, event }))] });
  });
  await page.route(`**/api/sessions/${id}/approvals/**`, (route) => {
    ackSubmitted = true;
    return route.fulfill({ status: 202, json: { requested: true } });
  });
  await page.goto(`/#/p/${project.id}/focus/${id}`);
  const card = page.getByRole('log', { name: '会话记录' }).getByTestId('msg-approval').last();
  await expect(card).toBeVisible();
  await expect(page.getByTestId('work-group-toggle').first()).toHaveAttribute('aria-expanded', 'false');
  await expect(card.locator('xpath=ancestor::*[@data-testid="work-group"]')).toHaveCount(0);
  await expect(card).toContainText('rm -rf build/');
  await expect(card.getByTestId('approval-countdown')).toContainText('秒内不回答就当拒绝');
  if (process.env['E2E_SCREENSHOTS']) {
    mkdirSync(process.env['E2E_SCREENSHOTS'], { recursive: true });
    await card.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(process.env['E2E_SCREENSHOTS'], 'timeline-approval-390.png') });
  }
  for (const button of [card.getByTestId('approval-allow'), card.getByTestId('approval-deny')]) {
    const box = await button.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
    expect(box!.width).toBeGreaterThan(250);
  }
  const answered = page.waitForRequest((request) => request.url().includes(`/api/sessions/${id}/approvals/`) && request.method() === 'POST');
  await card.getByTestId('approval-allow').click();
  const request = await answered;
  expect(ackSubmitted).toBe(true);
  expect(decodeURIComponent(request.url())).toContain('/approvals/run_x:req_1');
  expect(request.postDataJSON()).toEqual({ decision: 'allow' });

  // 202 只是「收到了」，不是允许/拒绝；不能在本地说成结论。
  await expect(card).toHaveAttribute('data-state', 'submitted');
  await expect(card.getByTestId('approval-submitted')).toContainText('已提交，等待结果确认');
  await expect(card.getByTestId('approval-verdict')).toHaveCount(0);
  await expect(card.getByTestId('approval-allow')).toHaveCount(0);
  await expect(card.getByTestId('approval-deny')).toHaveCount(0);

  // 显式提问只展示原始问题，不声称仍在等待，也不自动生成答案。
  const question = page.getByRole('log', { name: '会话记录' }).getByTestId('agent-question');
  await expect(question).toBeVisible();
  await expect(question).toContainText('Agent 提问');
  await expect(question.getByTestId('agent-question-note')).toHaveText('这是当时的提问');
  await expect(question).toContainText('用 A 还是 B？');
  await expect(question.getByText('A', { exact: true })).toBeVisible();
  await expect(question).not.toContainText('已回答');

  // 刷新后只认 journal：运行时实际给的是拒绝，和刚才点的允许不同。
  journalResolved = true;
  const me = (await (await page.request.get('/api/auth/state')).json()) as { user: { id: string } };
  await page.evaluate(
    (userId) => localStorage.setItem(`agent-hub.display.${userId}`, JSON.stringify({ tools: 'hidden' })),
    me.user.id
  );
  await page.reload();
  const persisted = page.getByRole('log', { name: '会话记录' }).getByTestId('msg-approval').last();
  await expect(persisted).toHaveAttribute('data-state', 'deny');
  await expect(persisted.getByTestId('approval-verdict')).toContainText('运行时已不再等待');
  await expect(persisted.getByTestId('approval-submitted')).toHaveCount(0);
  await expect(persisted.getByTestId('approval-allow')).toHaveCount(0);
  await expect(persisted.getByTestId('approval-deny')).toHaveCount(0);
  const persistedQuestions = page.getByRole('log', { name: '会话记录' }).getByTestId('agent-question');
  await expect(persistedQuestions).toHaveCount(1);
  await expect(persistedQuestions).toContainText('用 A 还是 B？');
  // 工具行设成隐藏后，仍保留能解析的提问卡；解析不了的原始参数不能冒充问题。
  await expect(page.getByText('RAW_QUESTION_SHOULD_NOT_RENDER')).toHaveCount(0);
});

test('审批回执不确定时只核对原记录，不重复发送（桌面与手机）', async ({ page, baseURL }) => {
  await loginByApi(page);
  const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
  const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
  const workerId = await ensureFakeWorker(page, baseURL!);
  const dir = mkdtempSync(join(tmpdir(), 'e2e-approval-fence-'));
  const project = await (await page.request.post('/api/projects', { data: { name: `审批核对 ${Date.now()}`, rootPath: dir, workerId }, headers })).json() as { id: string };
  const task = await (await page.request.post('/api/tasks', { data: { projectId: project.id, title: '审批核对' }, headers })).json() as { id: string };
  const { id } = await (await page.request.post('/api/sessions/derive', { data: { taskId: task.id, agentId: FAKE_AGENT_ID, model: '' }, headers })).json() as { id: string };
  await page.request.post(`/api/sessions/${id}/prompt`, { data: { text: '你好', attachments: [] }, headers });
  await expect.poll(async () => ((await (await page.request.get(`/api/sessions/${id}/events`)).json()) as Array<{ event?: { kind?: string } }>).some((entry) => entry.event?.kind === 'ended'), { timeout: 30_000 }).toBe(true);
  let requestId = '';
  let resolved = false;
  let readError = false;
  let readDenied = false;
  let mode: 'network' | '500' | 'malformed' | '401' | '403' | '400' = 'network';
  let posts = 0;
  let reads = 0;
  let accountSuffix = '';
  await page.route('**/api/auth/state', async (route) => {
    const response = await route.fetch();
    const state = await response.json() as { user: { id: string } | null };
    return route.fulfill({ response, json: { ...state, user: state.user ? { ...state.user, id: `${state.user.id}${accountSuffix}` } : null } });
  });
  await page.route(`**/api/sessions/${id}/events**`, async (route) => {
    reads++;
    if (readDenied) return route.fulfill({ status: 403, json: { error: { code: 'forbidden', message: '权限不足' } } });
    if (readError) return route.fulfill({ status: 500, json: { error: { message: 'unavailable' } } });
    const response = await route.fetch();
    const entries = await response.json() as Array<{ seq: number; at: number }>;
    const last = entries[entries.length - 1]!;
    const events = [{ kind: 'approval', phase: 'request', id: requestId, title: `危险操作 ${requestId}`, expiresAt: Date.now() + 120_000 }, ...(resolved ? [{ kind: 'approval', phase: 'resolved', id: requestId, decision: 'deny', by: 'runtime' }] : [])];
    return route.fulfill({ response, json: [...entries, ...events.map((event, index) => ({ ...last, seq: last.seq + index + 1, event }))] });
  });
  await page.route(`**/api/sessions/${id}/approvals/**`, async (route) => {
    posts++;
    if (mode === 'network') return route.abort('connectionreset');
    if (mode === 'malformed') return route.fulfill({ status: 202, json: { requested: false } });
    return route.fulfill({ status: Number(mode), json: { error: mode === '400' ? { code: 'invalid', message: 'decision 是 allow 或 deny' } : { code: 'test', message: '测试错误' } } });
  });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    for (const next of ['network', '500', 'malformed', '401', '403', '400'] as const) {
      mode = next; requestId = `run_${width}_${next}:req`; resolved = false; readError = false; readDenied = false; posts = 0;
      await page.goto(`/#/p/${project.id}/focus/${id}`);
      // Hash-only navigation to the same URL does not fetch a new journal. Start
      // each case from a fresh authoritative response for this specific ID.
      await page.reload();
      const cards = page.getByRole('log', { name: '会话记录' }).getByTestId('msg-approval');
      const title = `危险操作 ${requestId}`;
      await expect(cards.filter({ hasText: title })).toHaveCount(1);
      const index = (await cards.allTextContents()).findIndex((text) => text.includes(title));
      expect(index).toBeGreaterThanOrEqual(0);
      // Keep a stable position after 403 deliberately hides the title.
      const card = cards.nth(index);
      await expect(card.getByTestId('approval-allow')).toBeVisible();
      await card.getByTestId('approval-allow').click();
      if (next === '401') {
        await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
        await page.reload(); // The mocked 401 did not revoke the real test cookie.
      }
      if (next === '400') {
        await expect(card.getByRole('alert')).toContainText('未提交');
        await expect(card.getByTestId('approval-allow')).toBeVisible();
      } else {
        await expect(card).toHaveAttribute('data-state', next === '401' || next === '403' ? 'auth' : 'unknown');
        await expect(card.getByTestId('approval-allow')).toHaveCount(0);
        await expect(card.getByTestId('approval-deny')).toHaveCount(0);
        if (next === '401' || next === '403') {
          await expect(card).toContainText('没有权限');
          await expect(card).not.toContainText('危险操作');
          expect(posts).toBe(1);
          continue;
        }
        readError = true;
        await card.getByTestId('approval-check').click();
        await expect(card.getByRole('alert')).toContainText('读取会话记录失败');
        readError = false;
        const before = reads;
        await card.getByTestId('approval-check').click();
        await expect(card.getByRole('alert')).toContainText('还没有这条审批的最终结果');
        expect(reads).toBeGreaterThan(before);
        await page.reload();
        await expect(card).toHaveAttribute('data-state', 'unknown');
        if (next === '500') {
          accountSuffix = '-other-account';
          await page.reload();
          await expect(card.getByTestId('approval-allow')).toBeVisible();
          accountSuffix = '';
          await page.reload();
          await expect(card).toHaveAttribute('data-state', 'unknown');
          await expect(card.getByTestId('approval-allow')).toHaveCount(0);
          readDenied = true;
          await card.getByTestId('approval-check').click();
          await expect(card).toHaveAttribute('data-state', 'auth');
          await expect(card).not.toContainText('危险操作');
          expect(posts).toBe(1);
          continue;
        }
        resolved = true;
        await card.getByTestId('approval-check').click();
        await expect(card.getByTestId('approval-verdict')).toContainText('运行时已不再等待');
        await expect(card.getByTestId('approval-allow')).toHaveCount(0);
      }
      expect(posts).toBe(1);
    }
  }
  rmSync(dir, { recursive: true, force: true });
});
