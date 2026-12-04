import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, type APIResponse, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { ensureFakeWorker, FAKE_AGENT_ID } from './fake-worker.ts';
import { mailedLink } from './login.ts';
import { currentRun } from './run-id.ts';

/** Bot v2 e2e 共用：服务端要带 AGENT_HUB_BOTS_V2=1 起（见 PR 说明）。 */
export const SHOTS = process.env['BOTS_V2_SHOTS'] ?? '/tmp/opencode/shots/bots-v2';
export const PASSWORD = 'bots v2 e2e pw 123';

export const csrfOf = async (context: BrowserContext) => (await context.cookies()).find((c) => c.name === 'hub_csrf')?.value ?? '';
export async function headersOf(page: Page, baseURL: string) { return { origin: baseURL, 'x-hub-csrf': await csrfOf(page.context()) }; }

export async function json<T>(request: Promise<APIResponse>, status = 200): Promise<T> {
  const response = await request;
  expect(response.status(), `${response.url()}: ${await response.text()}`).toBe(status);
  return response.json() as Promise<T>;
}

export const tool = (name: string, args?: object) => `please-tool:${name}${args ? ` args=${Buffer.from(JSON.stringify(args)).toString('base64url')}` : ''}`;

export interface BotView { botId: string; handle: string; displayName: string; firstRun: boolean; permission: { mode: string | null; locked: boolean }; askers: { subject: string }[]; home: { ok: boolean } }

export async function setupProject(page: Page, baseURL: string, name = 'Bot v2 家') {
  const workerId = await ensureFakeWorker(page, baseURL, FAKE_AGENT_ID, { agentArgs: ['--mcp-http'] });
  const root = mkdtempSync(join(tmpdir(), 'bots-v2-'));
  const h = await headersOf(page, baseURL);
  const project = await json<{ id: string }>(page.request.post('/api/projects', { data: { name, rootPath: root, workerId }, headers: h }), 201);
  return { workerId, root, projectId: project.id };
}

export async function createBot(page: Page, baseURL: string, projectId: string, extra: Record<string, unknown> = {}) {
  const handle = `b${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`;
  return json<BotView>(page.request.post('/api/v2/bots', {
    data: { handle, displayName: '小盯', color: 'sky', purpose: '盯 CI，红了告诉我', runtime: FAKE_AGENT_ID, homeProjectId: projectId, ...extra },
    headers: await headersOf(page, baseURL)
  }), 201);
}

type Entry = { seq: number; event: { kind: string; delta?: string; text?: string; outcome?: string; textOrigin?: string } };
/** 发一条，等这一轮结束，返回这一轮 Bot 说的话。 */
export async function say(page: Page, baseURL: string, botId: string, text: string, requestId = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`) {
  const accepted = await json<{ chatId: string; receipt: { seq: number; sessionId: string } }>(page.request.post(`/api/v2/bots/${botId}/messages`, { data: { requestId, text }, headers: await headersOf(page, baseURL) }), 202);
  let reply = '';
  await expect.poll(async () => {
    const out = await json<{ entries: Entry[] }>(page.request.get(`/api/v2/bots/${botId}/chats/${accepted.chatId}/events?after=${accepted.receipt.seq - 1}`));
    const ended = out.entries.find((e) => e.seq > accepted.receipt.seq && e.event.kind === 'ended');
    // 只取这一轮（到第一个 ended 为止）：后面的轮次（比如很快回来的 worker 报告）不算。
    reply = out.entries.filter((e) => e.seq > accepted.receipt.seq && (!ended || e.seq < ended.seq) && e.event.kind === 'text').map((e) => e.event.delta ?? '').join('');
    return ended?.event.outcome ?? null;
  }, { timeout: 30_000 }).toBe('done');
  return { ...accepted, reply };
}

export async function invite(owner: Page, browser: Browser, tag: string, viewport = { width: 1280, height: 860 }) {
  const email = `${tag}-${currentRun()}-${Date.now().toString(36)}@example.com`;
  const sent = await owner.request.post('/api/team/invites', { headers: { 'x-hub-csrf': await csrfOf(owner.context()) }, data: { email, role: 'member' } });
  expect(sent.status(), await sent.text()).toBe(201);
  const token = new URL((await mailedLink(email, 'invite')).replace('#/invite?', '?')).searchParams.get('token');
  const context = await browser.newContext({ viewport });
  expect((await context.request.post('/api/auth/invite/accept', { data: { token, password: PASSWORD, displayName: tag } })).ok()).toBe(true);
  const team = (await (await owner.request.get('/api/team')).json()) as { members: { id: string; email: string }[] };
  return { email, id: team.members.find((m) => m.email === email)!.id, context, page: await context.newPage() };
}
