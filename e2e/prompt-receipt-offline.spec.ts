import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { expectDraft } from './composer-draft.ts';
import { loginByApi } from './login.ts';
import { FAKE_AGENT_ID, ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';

/** 核对不写入、显式重试保留身份，以及机器离线时两个入口均可持久排队。 */
async function openSession(page: Page, baseURL: string, dir: string) {
  await loginByApi(page);
  const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
  const headers = { origin: baseURL, 'x-hub-csrf': csrf };
  const workerId = await ensureFakeWorker(page, baseURL);
  const post = async (url: string, data: object) => {
    const response = await page.request.post(url, { headers, data });
    expect(response.status(), await response.text()).toBe(201);
    return await response.json() as { id: string };
  };
  const project = await post('/api/projects', { name: `e2e 弱网 ${Date.now().toString(36)}`, rootPath: dir, workerId });
  const task = await post('/api/tasks', { projectId: project.id, title: '弱网' });
  const derived = await page.request.post('/api/sessions/derive', {
    data: { taskId: task.id, agentId: FAKE_AGENT_ID, model: '' },
    headers
  });
  expect(derived.status(), await derived.text()).toBe(201);
  const { id } = (await derived.json()) as { id: string };
  await page.goto(`/#/p/${project.id}/focus/${id}`);
  const area = page.getByLabel('发送消息');
  await expect(area).toBeVisible();
  return { area, headers, project, sessionId: id };
}

/** 已经进 journal 的 prompt 条数（按文本数，够用了）。 */
async function promptCount(page: Page, headers: Record<string, string>, sessionId: string, text: string): Promise<number> {
  const events = (await (await page.request.get(`/api/sessions/${sessionId}/events`, { headers })).json()) as Array<{
    event: { kind: string; text?: string };
  }>;
  return events.filter((entry) => entry.event.kind === 'prompt' && entry.event.text === text).length;
}

for (const width of [1280, 390]) {
  test(`机器离线：说明原因，仍可发送并持久排队 (${width}px)`, async ({ page, baseURL }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width, height: 844 });
    await loginByApi(page);
    const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
    const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
    const dir = mkdtempSync(join(tmpdir(), 'e2e-offline-queue-'));
    let workerId = '';
    try {
      workerId = await ensureFakeWorker(page, baseURL!, FAKE_AGENT_ID);
      const post = async <T>(url: string, data: unknown): Promise<T> => {
        const response = await page.request.post(url, { data, headers });
        expect(response.ok(), await response.text()).toBe(true);
        return await response.json() as T;
      };
      const project = await post<{ id: string }>('/api/projects', { name: `offline-queue-${width}-${Date.now()}`, rootPath: dir, workerId });
      const task = await post<{ id: string }>('/api/tasks', { projectId: project.id, title: '离线排队' });
      const session = await post<{ id: string }>('/api/sessions/derive', { taskId: task.id, agentId: FAKE_AGENT_ID, model: '' });
      const api = `/api/sessions/${session.id}`;
      await page.goto(`/#/p/${project.id}/focus/${session.id}`);
      const area = page.getByLabel('发送消息');
      await expect(area).toBeVisible();

      // 断开真正的独立 Worker；/workers 和 /startup 都由服务器报告，不造矛盾夹具。
      stopFakeWorker();
      await expect.poll(async () => {
        const workers = (await (await page.request.get('/api/workers')).json()) as Array<{ id?: string; workerId?: string; state: string }>;
        return workers.find((worker) => (worker.workerId ?? worker.id) === workerId)?.state;
      }, { timeout: 30_000 }).toBe('offline');
      await expect.poll(async () => ((await (await page.request.get(`${api}/startup`)).json()) as { state: string }).state, { timeout: 30_000 }).toBe('offline');
      const status = page.getByTestId('session-startup-status');
      await expect(status).toHaveAttribute('data-state', 'offline');
      await expect(status).toContainText('机器离线');
      await expect(status).toContainText('消息可先排队');

      const rows = async () => (await (await page.request.get(`${api}/deliveries`)).json()) as Array<{ id: string; state: string; attempt: number }>;
      await page.goto(`/#/p/${project.id}/canvas`);
      const card=page.locator('.react-flow__node-session').filter({has:page.getByLabel(/^对 .* 说一句$/)}).first();
      const mini=card.getByLabel(/^对 .* 说一句$/);
      await expect(mini).toBeVisible(); await mini.fill('另一条草稿');
      await expect(card.getByText(/消息可先交给服务器排队/)).toBeVisible();
      const queue = card.getByRole('button', { name: '加入队列' });
      await expect(queue).toBeEnabled();
      const cardAck = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith(`${api}/prompt`));
      await queue.click();
      const cardResponse = await cardAck;
      expect(cardResponse.status()).toBe(202);
      const cardDelivery = (await cardResponse.json() as { deliveryId: string }).deliveryId;
      await expect.poll(async () => {
        const delivery = (await rows()).find((row) => row.id === cardDelivery);
        return `${delivery?.state}/${delivery?.attempt}`;
      }).toBe('queued/0');
    } finally {
      stopFakeWorker();
      if (workerId) await page.request.delete(`/api/workers/${encodeURIComponent(workerId)}`, { headers }).catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('响应在服务端202之后丢失；查询原消息，不恢复重复草稿',async ({page,baseURL})=>{
  const dir=mkdtempSync(join(tmpdir(),'e2e-ackloss-'));
  try {
    await page.addInitScript(() => {
      class SilentEventSource { static readonly CLOSED = 2; readyState = 0; close() {} addEventListener() {} removeEventListener() {} }
      (window as unknown as { EventSource: unknown }).EventSource = SilentEventSource;
    });
    const {area,headers,sessionId}=await openSession(page,baseURL!,dir);
    const text='仅用于核对回执的无副作用测试'; const ids:string[]=[]; let firstStatus=0;
    await page.route(`**/api/sessions/${sessionId}/prompt`,async route=>{
      if(route.request().method()!=='POST') return route.continue();
      ids.push(route.request().postDataJSON().clientMessageId);
      if(ids.length>1) return route.continue();
      const res=await route.fetch(); firstStatus=res.status(); await route.abort('connectionreset');
    });
    await area.fill(text); await area.press('Control+Enter');
    await expect.poll(()=>firstStatus).toBe(202); await expectDraft(area, '');
    expect(await promptCount(page,headers,sessionId,text)).toBe(1);
    await expect(page.getByTestId('pending-check')).toBeVisible();
    await page.getByTestId('pending-check').click();
    await expect(page.getByTestId('pending-unknown')).toContainText('已在会话记录中找到这条消息');
    await expect(page.getByTestId('pending-retry')).toHaveCount(0);
    await expect.poll(()=>promptCount(page,headers,sessionId,text)).toBe(1);
    expect(ids.length).toBe(1);
  } finally {stopFakeWorker();rmSync(dir,{recursive:true,force:true});}
});

test('未确认的请求保留原 ID；新草稿独立，明确拒绝恢复草稿', async ({ page, baseURL }) => {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-retry-id-'));
  try {
    const { area, headers, sessionId } = await openSession(page, baseURL!, dir);
    const ids: string[] = [];
    let mode: 'lost' | 'normal' | 'reject' = 'lost';
    await page.route(`**/api/sessions/${sessionId}/prompt`, async (route) => {
      ids.push(route.request().postDataJSON().clientMessageId);
      if (mode === 'lost') { mode = 'normal'; await route.abort('connectionreset'); return; }
      if (mode === 'reject') { await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: { code: 'bad_request', message: '明确拒绝' } }) }); return; }
      await route.continue();
    });
    await area.fill('原始消息');
    await area.press('Control+Enter');
    await expect(page.getByTestId('pending-retry')).toBeVisible();
    await area.fill('独立新草稿');
    await page.getByTestId('pending-check').click();
    await expect(page.getByTestId('pending-unknown')).toContainText('记录中暂未看到这条消息，送达结果仍未确认');
    expect(ids).toHaveLength(1);
    expect(await promptCount(page, headers, sessionId, '原始消息')).toBe(0);
    await page.getByTestId('pending-retry').click();
    await expect.poll(() => promptCount(page, headers, sessionId, '原始消息')).toBe(1);
    expect(ids[1]).toBe(ids[0]);
    const events = await (await page.request.get(`/api/sessions/${sessionId}/events`, { headers })).json() as Array<{ event: { kind: string; text?: string; clientMessageId?: string } }>;
    expect(events.filter(({ event }) => event.kind === 'prompt' && event.text === '原始消息').map(({ event }) => event.clientMessageId)).toEqual([ids[0]]);
    await expectDraft(area, '独立新草稿');
    await area.press('Control+Enter');
    await expect.poll(() => promptCount(page, headers, sessionId, '独立新草稿')).toBe(1);
    expect(ids[2]).not.toBe(ids[0]);
    await area.fill('独立新草稿');
    await area.press('Control+Enter');
    await expect.poll(() => promptCount(page, headers, sessionId, '独立新草稿')).toBe(2);
    expect(ids[3]).not.toBe(ids[2]);
    mode = 'reject';
    await area.fill('拒绝后保留');
    await area.press('Control+Enter');
    await expectDraft(area, '拒绝后保留');
    await expect(page.getByText('明确拒绝')).toBeVisible();
    expect(await promptCount(page, headers, sessionId, '拒绝后保留')).toBe(0);
  } finally { stopFakeWorker(); rmSync(dir, { recursive: true, force: true }); }
});

test('刷新只保留待确认消息的身份，不保存正文或附件', async ({ page, baseURL }) => {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-receipt-reload-'));
  try {
    const { area, sessionId } = await openSession(page, baseURL!, dir);
    await page.route(`**/api/sessions/${sessionId}/prompt`, (route) => route.abort('connectionreset'));
    const secret = '刷新前的私人内容';
    await area.fill(secret);
    await area.press('Control+Enter');
    await expect(page.getByTestId('pending-retry')).toBeVisible();
    const storage = await page.evaluate(() => JSON.stringify(sessionStorage));
    expect(storage).not.toContain(secret);
    await page.reload();
    await expect(page.getByTestId('pending-unknown')).toContainText('内容未保存');
    await expectDraft(page.getByLabel('发送消息'), '');
    await expect(page.getByTestId('pending-retry')).toHaveCount(0);
    await page.getByTestId('pending-check').click();
    await expect(page.getByTestId('pending-unknown')).toContainText('记录中暂未看到这条消息，送达结果仍未确认');
  } finally { stopFakeWorker(); rmSync(dir, { recursive: true, force: true }); }
});
