import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { loginByApi } from './login.ts';
import { ensureFakeWorker, FAKE_AGENT_ID, stopFakeWorker } from './fake-worker.ts';

type Entry = { seq: number; event: { kind: string; text?: string; deliveryId?: string; outcome?: string; messageSource?: { messageId?: string } } };
type Delivery = { id: string; seq: number; state: string };
type Message = { messageId: string; status: string; body: string; wake: boolean; reply: string | null };

test.afterAll(stopFakeWorker);

test('queued wake is pumped after an answered ask releases its delivery', async ({ page, baseURL }) => {
  test.setTimeout(90_000);
  await loginByApi(page);
  const csrf = (await page.context().cookies()).find((c) => c.name === 'hub_csrf')?.value ?? '';
  const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
  const rootPath = mkdtempSync('/tmp/ah-p2p-proof-');
  const gate = join(rootPath, 'gate');
  mkdirSync(gate);
  const starts = (name: string) => existsSync(join(gate, `${name}.started`)) ? readFileSync(join(gate, `${name}.started`), 'utf8').trim().split('\n').length : 0;
  try {
    const workerId = await ensureFakeWorker(page, baseURL!, FAKE_AGENT_ID, { agentArgs: ['--gate-dir', gate] });
    const post = async (path: string, data: object) => {
      const response = await page.request.post(path, { data, headers });
      expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
      return response.json();
    };
    const project = await post('/api/projects', { name: `p2p queue proof ${Date.now()}`, rootPath, workerId }) as { id: string };
    const task = await post('/api/tasks', { projectId: project.id, title: 'p2p queue proof' }) as { id: string };
    const derive = async () => (await post('/api/sessions/derive', { taskId: task.id, agentId: FAKE_AGENT_ID, workerId, model: '' }) as { id: string }).id;
    const a = await derive();
    const b = await derive();
    const c = await derive();
    const events = async (): Promise<Entry[]> => (await (await page.request.get(`/api/sessions/${b}/events`)).json()) as Entry[];
    const deliveries = async (): Promise<Delivery[]> => (await (await page.request.get(`/api/sessions/${b}/deliveries`)).json()) as Delivery[];
    const messages = async (): Promise<Message[]> => ((await (await page.request.get(`/api/sessions/${b}/messages`)).json()) as { messages: Message[] }).messages;
    const ask = await post(`/api/sessions/${a}/messages`, { kind: 'ask', to: `session:${b}`, body: 'please-hold:a', wake: true }) as { messageId: string };
    await expect.poll(() => starts('hold-a'), { timeout: 30_000 }).toBe(1);
    const askPrompt = (await events()).find(({ event }) => event.kind === 'prompt' && event.messageSource?.messageId === ask.messageId);
    expect(askPrompt, 'ask prompt with matching message ID').toBeTruthy();
    const askDelivery = (await deliveries()).find((row) => row.seq === askPrompt!.seq);
    expect(askDelivery, 'ask prompt has a real delivery').toBeTruthy();
    expect(askDelivery!.state).toBe('sending');
    const wake = await post(`/api/sessions/${c}/messages`, { kind: 'send', to: `session:${b}`, body: 'please-mark:b', wake: true }) as { messageId: string };
    expect((await messages()).find((m) => m.messageId === wake.messageId)).toMatchObject({ status: 'queued', wake: true });
    expect(starts('mark-b')).toBe(0);
    expect((await events()).filter(({ event }) => event.kind === 'prompt' && event.messageSource?.messageId === wake.messageId)).toHaveLength(0);
    writeFileSync(join(gate, 'hold-a.go'), 'go\n');
    await expect.poll(async () => {
      const row = (await deliveries()).find((d) => d.id === askDelivery!.id);
      const ended = (await events()).filter(({ event }) => event.kind === 'ended' && event.deliveryId === askDelivery!.id).map(({ event }) => event.outcome);
      const message = (await messages()).find((m) => m.messageId === ask.messageId);
      return { state: row?.state, ended, ask: message?.status };
    }, { timeout: 30_000 }).toEqual({ state: 'delivered', ended: ['done'], ask: 'answered' });
    await expect.poll(() => starts('mark-b'), { timeout: 8_000, intervals: [250, 500, 1000], message: 'queued wake should enter the runtime after the ask delivery is released' }).toBe(1);
    const wakePrompts = (await events()).filter(({ event }) => event.kind === 'prompt' && event.messageSource?.messageId === wake.messageId);
    expect(wakePrompts).toHaveLength(1);
    const wakeDelivery = (await deliveries()).find((d) => d.seq === wakePrompts[0]!.seq);
    expect(wakeDelivery).toBeTruthy();
    await expect.poll(async () => ({
      state: (await deliveries()).find((d) => d.id === wakeDelivery!.id)?.state,
      ended: (await events()).filter(({ event }) => event.kind === 'ended' && event.deliveryId === wakeDelivery!.id).map(({ event }) => event.outcome)
    }), { timeout: 8_000 }).toEqual({ state: 'delivered', ended: ['done'] });
    expect(starts('mark-b')).toBe(1);
    expect((await events()).filter(({ event }) => event.kind === 'prompt' && event.messageSource?.messageId === wake.messageId)).toHaveLength(1);
  } finally {
    rmSync(rootPath, { recursive: true, force: true });
  }
});
