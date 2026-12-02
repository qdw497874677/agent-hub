import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';

for (const width of [390, 1280]) test(`Bot 工作区：只读选择、交办、续发和刷新 ${width}`, async ({ page, baseURL }) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
  await loginByApi(page);
  const root = mkdtempSync(join(tmpdir(), 'bot-workspace-'));
  try {
    const workerId = await ensureFakeWorker(page, baseURL!, FAKE_AGENT_ID, { agentArgs: ['--gate-dir', root] });
    const headers = { origin: baseURL!, 'x-hub-csrf': (await page.context().cookies()).find(c => c.name === 'hub_csrf')!.value };
    const projectResponse = await page.request.post('/api/projects', { headers, data: { name: `交办 ${width}`, rootPath: root, workerId } });
    expect(projectResponse.status()).toBe(201);
    const project = (await projectResponse.json()).id as string;
    const botResponse = await page.request.post(`/api/projects/${project}/agents`, { headers, data: { name: `member${width}`, displayName: '审查成员', agentId: FAKE_AGENT_ID } });
    expect(botResponse.status()).toBe(201);
    const bot = (await botResponse.json()).id as string;
    const path = `/api/projects/${project}/bots/${bot}/conversation`;
    const writes: string[] = [];
    page.on('request', request => { if (request.method() !== 'GET' && request.url().includes('/conversation')) writes.push(request.url()); });
    await page.goto(`/#/bots/${project}`);
    await page.locator(`[data-testid="bot-item"][data-name="member${width}"] a`).click();
    await expect(page.getByTestId('bot-direct')).toBeVisible();
    expect(writes).toHaveLength(0);
    expect(await (await page.request.get(path)).json()).toMatchObject({ sessionId: null, canSend: true });
    await page.getByTestId('bot-direct-draft').fill('please-mark:first');
    const admission = page.waitForResponse(response => response.url().endsWith('/conversation/messages') && response.request().method() === 'POST');
    await page.getByTestId('bot-direct-send').click();
    const admitted = await admission;
    expect(admitted.status()).toBe(202);
    const receipt = await admitted.json() as { sessionId: string; deliveryId: string };
    await expect(page.getByTestId('bot-journal')).toContainText('please-mark:first');
    await expect(page.getByTestId('bot-journal')).toContainText('marked:first');
    await expect(page.getByTestId('bot-ended')).toHaveCount(1);
    await expect(page.getByTestId('bot-ended').first()).toContainText('本轮已结束');
    const sessionId = (await (await page.request.get(path)).json()).sessionId as string;
    expect(sessionId).toBeTruthy();
    expect(sessionId).toBe(receipt.sessionId);
    await page.getByRole('link', { name: '工作记录', exact: true }).click();
    await expect(page.getByTestId('bot-work-item')).toContainText('直接交办');
    await expect(page.getByTestId('bot-work-item')).toContainText('本轮已结束');
    await expect(page.getByTestId('bot-work-item').getByRole('link', { name: '查看会话' })).toHaveAttribute('href', `#/p/${project}/focus/${sessionId}`);
    const work = await (await page.request.get(`/api/projects/${project}/bots/${bot}/work`)).json();
    expect(work.items).toEqual(expect.arrayContaining([expect.objectContaining({ sessionId, source: { kind: 'direct', id: sessionId }, latestDelivery: expect.objectContaining({ deliveryId: receipt.deliveryId, outcome: 'done' }) })]));
    await page.getByRole('link', { name: '交办', exact: true }).click();
    await page.getByTestId('bot-direct-draft').fill('please-mark:second');
    await page.getByTestId('bot-direct-send').click();
    await expect(page.getByTestId('bot-ended')).toHaveCount(2);
    expect((await (await page.request.get(path)).json()).sessionId).toBe(sessionId);
    await page.reload();
    await expect(page.getByTestId('bot-journal')).toContainText('please-mark:second');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: `${process.env.E2E_SHOTS_DIR}/bot-workspace-${width}.png`, fullPage: true });
    if (width === 390) {
      const cursors: string[] = [];
      await page.route(`**/api/sessions/${sessionId}/events**`, route => {
        const after = new URL(route.request().url()).searchParams.get('after');
        cursors.push(after ?? 'initial');
        return route.fulfill({ json: after ? [] : [
          { seq: 1, event: { kind: 'prompt', text: '流式提问' } },
          { seq: 2, event: { kind: 'text', delta: '第一段', textOrigin: 'main_assistant' } },
          { seq: 3, event: { kind: 'text', delta: '第二段', textOrigin: 'main_assistant' } },
          { seq: 4, event: { kind: 'ended', outcome: 'done', outcomeUnknown: true } },
          { seq: 5, event: { kind: 'ended', outcome: 'failed' } }
        ] });
      }); // 合同 fixture：拆分 delta 与旧的未知结果
      await page.reload();
      const journal = page.getByTestId('bot-journal');
      await expect(journal).toContainText('第一段第二段');
      await expect(journal.getByText('Bot 回复', { exact: true })).toHaveCount(1);
      await expect(page.getByTestId('bot-ended').nth(0)).toHaveText('结果未确认');
      await expect(page.getByTestId('bot-ended').nth(1)).toHaveText('本轮失败');
      await expect.poll(() => cursors).toContain('5');
      expect(cursors.filter(c => c === 'initial')).toHaveLength(1);
    }
  } finally { stopFakeWorker(); rmSync(root, { recursive: true, force: true }); }
});

for (const width of [320, 390, 768, 1280]) test(`工作记录合同 fixture：来源、状态、只读导航 ${width}`, async ({ page, baseURL }) => {
  await page.setViewportSize({ width, height: 844 });
  await loginByApi(page);
  const root = mkdtempSync(join(tmpdir(), 'bot-work-view-'));
  try {
    const workerId = await ensureFakeWorker(page, baseURL!, FAKE_AGENT_ID, { agentArgs: ['--gate-dir', root] });
    const headers = { origin: baseURL!, 'x-hub-csrf': (await page.context().cookies()).find(c => c.name === 'hub_csrf')!.value };
    const project = (await (await page.request.post('/api/projects', { headers, data: { name: `记录 ${width}`, rootPath: root, workerId } })).json()).id as string;
    const created = await page.request.post(`/api/projects/${project}/agents`, { headers, data: { name: `records${width}`, displayName: '记录成员', agentId: FAKE_AGENT_ID } });
    expect(created.status()).toBe(201);
    const bot = (await created.json()).id as string;
    const base = `/#/bots/${project}/member/${bot}`;
    let workGets = 0; let conversationGets = 0; let writes = 0;
    page.on('request', request => {
      if (request.url().includes(`/bots/${bot}/work`)) workGets++;
      if (request.url().includes(`/bots/${bot}/conversation`)) conversationGets++;
      if (request.method() !== 'GET') writes++;
    });
    let summaryGets = 0;
    await page.route(`**/api/projects/${project}/bot-work-summary`, route => { summaryGets++; return route.fulfill({ json: { items: [
      { botId: bot, sessionId: 'session-task', sourceKind: 'task', state: 'queued', outcome: null, pending: ['spawn'] }
    ] } }); });
    await page.route(`**/api/projects/${project}/bots/${bot}/work`, route => route.fulfill({ json: { items: [
      { sessionId: 'session-direct', source: { kind: 'direct', id: 'session-direct' }, latestDelivery: { deliveryId: 'd1', state: 'delivered', createdAt: 1730000000000, updatedAt: 1730000000000, outcome: null }, artifacts: [] },
      { sessionId: 'session-task', source: { kind: 'task', id: 'task-id', label: '设计任务' }, pending: ['spawn', 'runtime'], latestDelivery: { deliveryId: 'd2', state: 'queued', createdAt: 1730000000000, updatedAt: 1730000000000, outcome: 'unknown' }, artifacts: [{ id: 'artifact1', label: '报告' }] },
      { sessionId: 'session-group', source: { kind: 'group', id: 'group-id' }, latestDelivery: null, artifacts: [] },
      { sessionId: 'session-other', source: { kind: 'session', id: 'session-other' }, latestDelivery: { deliveryId: 'd3', state: 'undelivered', createdAt: 1730000000000, updatedAt: 1730000000000, outcome: 'failed' }, artifacts: [] }
    ] } }));
    await page.goto(`/#/bots/${project}`);
    await expect(page.getByTestId('bot-summary-pending')).toContainText('待决定');
    expect(summaryGets).toBe(1);
    expect(workGets).toBe(0);
    await page.getByTestId('bot-item').locator('a').click();
    await expect(page.getByTestId('bot-work')).toBeVisible();
    expect(conversationGets).toBe(0);
    await page.getByRole('link', { name: '交办', exact: true }).click();
    await expect(page.getByTestId('bot-direct')).toBeVisible();
    await page.getByTestId('bot-direct-draft').fill('草稿只在内存');
    await page.getByRole('link', { name: '工作记录', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/member/${bot}/work$`));
    const items = page.getByTestId('bot-work-item');
    await expect(items).toHaveCount(4);
    await expect(items.nth(0)).toContainText('已投递');
    await expect(items.nth(0)).not.toContainText('本轮已结束');
    await expect(items.nth(1)).toContainText('本轮结果未确认');
    await expect(items.nth(2)).toContainText('暂无投递回执');
    await expect(items.nth(3)).toContainText('本轮失败');
    await expect(items.nth(1)).toContainText('报告');
    await expect(items.nth(1)).toContainText('设计任务');
    await expect(items.nth(1).getByTestId('bot-work-pending-spawn')).toHaveAttribute('href', `#/p/${project}/focus/session-task/messages`);
    await expect(items.nth(1).getByTestId('bot-work-pending-runtime')).toHaveAttribute('href', `#/p/${project}/focus/session-task/timeline`);
    await expect(items.nth(1).locator('details')).not.toHaveAttribute('open', '');
    await expect(items.nth(2).getByRole('link', { name: '查看来源群' })).toHaveAttribute('href', `#/messages/${project}/group-id`);
    await expect(items.nth(1).getByRole('link', { name: '查看会话' })).toHaveAttribute('href', `#/p/${project}/focus/session-task`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: `${process.env.E2E_SHOTS_DIR}/bot-work-fixture-${width}.png`, fullPage: true });
    const previous = conversationGets;
    await page.reload();
    await expect(items).toHaveCount(4);
    expect(conversationGets).toBe(previous);
    expect(writes).toBe(0);
    await page.getByRole('link', { name: '交办', exact: true }).click();
    await page.getByTestId('bot-direct-draft').fill('另一个草稿');
    await page.getByRole('link', { name: '工作记录', exact: true }).click();
    await page.getByRole('link', { name: '交办', exact: true }).click();
    await expect(page.getByTestId('bot-direct-draft')).toHaveValue('另一个草稿');
    if (width === 320) {
      await page.unroute(`**/api/projects/${project}/bots/${bot}/work`);
      await page.route(`**/api/projects/${project}/bots/${bot}/work`, route => route.fulfill({ status: 403, json: { error: { code: 'forbidden', message: '访问被拒绝' } } }));
      await page.getByRole('link', { name: '工作记录', exact: true }).click();
      await expect(page.getByRole('alert')).toContainText('无权查看工作记录');
      await expect(items).toHaveCount(0);
      await page.unroute(`**/api/projects/${project}/bots/${bot}/work`);
      await page.route(`**/api/projects/${project}/bots/${bot}/work`, route => route.fulfill({ status: 500, json: { error: { code: 'server_error', message: '暂时不可用' } } }));
      await page.getByRole('button', { name: '重试' }).click();
      await expect(page.getByRole('alert')).toContainText('工作记录加载失败');
      await page.unroute(`**/api/projects/${project}/bots/${bot}/work`);
      let summaryGets = 0;
    await page.route(`**/api/projects/${project}/bot-work-summary`, route => { summaryGets++; return route.fulfill({ json: { items: [
      { botId: bot, sessionId: 'session-task', sourceKind: 'task', state: 'queued', outcome: null, pending: ['spawn'] }
    ] } }); });
    await page.route(`**/api/projects/${project}/bots/${bot}/work`, route => route.fulfill({ json: { items: [] } }));
      await page.getByRole('button', { name: '重试' }).click();
      await expect(page.getByTestId('bot-work')).toContainText('没有可查看的最近工作记录');
    }
  } finally { stopFakeWorker(); rmSync(root, { recursive: true, force: true }); }
});

test('丢失提交响应后只读核对，不重复提交；窄屏搜索与权限错误', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await page.addInitScript(() => { Object.defineProperty(crypto, 'randomUUID', { value: undefined }); });
  await loginByApi(page);
  const root = mkdtempSync(join(tmpdir(), 'bot-receipt-'));
  try {
    const workerId = await ensureFakeWorker(page, baseURL!, FAKE_AGENT_ID, { agentArgs: ['--gate-dir', root] });
    const headers = { origin: baseURL!, 'x-hub-csrf': (await page.context().cookies()).find(c => c.name === 'hub_csrf')!.value };
    const project = (await (await page.request.post('/api/projects', { headers, data: { name: '核对项目', rootPath: root, workerId } })).json()).id as string;
    const created = await page.request.post(`/api/projects/${project}/agents`, { headers, data: { name: 'receiptbot', displayName: '重复名字', agentId: FAKE_AGENT_ID, description: '职责'.repeat(100) } });
    expect(created.status()).toBe(201);
    const bot = (await created.json()).id as string;
    const other = await page.request.post(`/api/projects/${project}/agents`, { headers, data: { name: 'receiptother', displayName: '重复名字', agentId: FAKE_AGENT_ID } });
    expect(other.status()).toBe(201);
    await page.goto(`/#/bots/${project}`);
    await page.getByTestId('bot-search').fill('receiptbot');
    await expect(page.getByTestId('bot-item')).toHaveCount(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    await page.getByTestId('bot-item').locator('a').click();
    let posts = 0;
    await page.route(`**/api/projects/${project}/bots/${bot}/conversation/messages`, async route => {
      posts++;
      await route.fetch();
      await route.abort('failed');
    });
    await page.getByTestId('bot-direct-draft').fill('please-mark:uncertain');
    await page.getByTestId('bot-direct-send').click();
    await expect(page.getByTestId('bot-direct-status')).toContainText('提交结果未确认');
    await expect(page.getByTestId('bot-direct-draft')).toHaveValue('please-mark:uncertain');
    let summaryGets = 0;
    await page.route(`**/api/projects/${project}/bot-work-summary`, route => { summaryGets++; return route.fulfill({ json: { items: [
      { botId: bot, sessionId: 'session-task', sourceKind: 'task', state: 'queued', outcome: null, pending: ['spawn'] }
    ] } }); });
    await page.route(`**/api/projects/${project}/bots/${bot}/work`, route => route.fulfill({ json: { items: [] } })); // 合同 fixture：work 服务尚未接入路由
    await page.getByRole('link', { name: '工作记录', exact: true }).click();
    await expect(page.getByTestId('bot-work')).toBeVisible();
    await page.getByRole('link', { name: '交办', exact: true }).click();
    await expect(page.getByTestId('bot-direct-draft')).toHaveValue('please-mark:uncertain');
    const saved = await page.evaluate(() => Object.entries(sessionStorage).filter(([k]) => k.startsWith('bot-direct-pending:')));
    expect(saved).toHaveLength(1);
    expect(JSON.stringify(saved)).not.toContain('please-mark:uncertain');
    await page.reload();
    await expect(page.getByTestId('bot-direct-draft')).toHaveValue('');
    await expect(page.getByTestId('bot-direct-check')).toBeVisible();
    await page.getByTestId('bot-direct-check').click();
    await expect(page.getByTestId('bot-direct-status')).toContainText('服务端确认已受理');
    await expect(page.getByTestId('bot-ended')).toContainText('本轮已结束');
    expect(posts).toBe(1);
    const view = await (await page.request.get(`/api/projects/${project}/bots/${bot}/conversation`)).json();
    const journal = await (await page.request.get(`/api/sessions/${view.sessionId}/events`)).json() as { event: { kind: string; text?: string } }[];
    expect(journal.filter(e => e.event.kind === 'prompt' && e.event.text === 'please-mark:uncertain')).toHaveLength(1);
    await page.setViewportSize({ width: 768, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(768);
    await page.screenshot({ path: `${process.env.E2E_SHOTS_DIR}/bot-workspace-768.png`, fullPage: true });
    await page.route(`**/api/projects/${project}/bots/${bot}/conversation`, route => route.fulfill({ status: 403, json: { error: { code: 'forbidden', message: '权限已撤销' } } }));
    await page.reload();
    await expect(page.getByRole('alert')).toContainText('权限已撤销');
    await expect(page.getByTestId('bot-journal')).toHaveCount(0);
  } finally { stopFakeWorker(); rmSync(root, { recursive: true, force: true }); }
});
