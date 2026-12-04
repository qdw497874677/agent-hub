import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';

test('real Hub and Worker change OpenCode model sources only after exact resume proof', async ({ page, baseURL }) => {
  test.setTimeout(150_000);
  const root = mkdtempSync(join(tmpdir(), 'ah-model-resume-'));
  const gate = join(root, 'resume');
  const ref = 'same-native-opencode';
  const providerIds: string[] = [];
  let headers: { origin: string; 'x-hub-csrf': string } | undefined;
  const readLines = (name: string) => {
    const path = `${gate}.${name}`;
    return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : [];
  };
  try {
    await loginByApi(page);
    const origin = baseURL!;
    const workerId = await ensureFakeWorker(page, origin, 'opencode', { agentArgs: ['--session-ref', ref, '--model-resume-gate', gate] });
    const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
    headers = { origin, 'x-hub-csrf': csrf };
    const request = (url: string, data: unknown) => page.request.post(url, { data, headers });
    const post = async <T>(url: string, data: unknown): Promise<T> => {
      const response = await request(url, data);
      expect(response.ok(), `${url}: ${await response.text()}`).toBe(true);
      return await response.json() as T;
    };
    const read = async <T>(url: string): Promise<T> => {
      const response = await page.request.get(url);
      expect(response.ok(), `${url}: ${await response.text()}`).toBe(true);
      return await response.json() as T;
    };
    const slug = `test-${randomUUID().slice(0, 8)}`;
    const hubModel = `hub-${slug}/model`;
    const nativeModel = 'fake/m2';
    const provider = await post<{ id: string }>('/api/providers', {
      slug, name: 'Isolated model source', scope: 'hub', protocol: 'openai-chat',
      baseUrl: 'http://127.0.0.1:1/v1', models: [{ id: 'model' }], routing: 'hub', apiKey: 'fixture-key'
    });
    providerIds.push(provider.id);
    const project = await post<{ id: string }>('/api/projects', { name: slug, rootPath: root, workerId });
    const task = await post<{ id: string }>('/api/tasks', { projectId: project.id, title: slug });
    const { id } = await post<{ id: string }>('/api/sessions/derive', { taskId: task.id, agentId: 'opencode', model: hubModel });
    const session = `/api/sessions/${id}`;
    const modelSwitch = `${session}/model-switch`;
    const state = () => read<{ state: string }>(modelSwitch);
    type Row = { id: string; model: string; agentSessionRef: string; workerId: string; workspaceId: string; optionSpec: Array<{ id: string; current: unknown }> };
    const current = () => read<Row>(session);
    type Event = { event: { kind: string; deliveryId?: string; outcome?: string; delta?: string } };
    const journal = () => read<Event[]>(`${session}/events`);
    // ACP load re-announces the slash commands. Their publication after a
    // proved restart is valid; replaying any conversation event is not.
    const conversation = (events: Event[]) => events.filter(({ event }) => event.kind !== 'commands');
    const effective = async (model: string, earlier: readonly string[]) => {
      const { deliveryId } = await post<{ deliveryId: string }>(`${session}/prompt`, { text: 'please-report-effective-model' });
      await expect.poll(async () => (await journal()).some(({ event }) => event.kind === 'ended' && event.deliveryId === deliveryId && event.outcome === 'done'), { timeout: 40_000 }).toBe(true);
      expect((await journal()).filter(({ event }) => event.kind === 'text').map(({ event }) => event.delta)).toEqual([...earlier, model].map((key) => `effective-model:${key}`));
    };
    const assertIdentity = (after: Row, before: Row, model: string) => {
      expect(after).toMatchObject({ id, model, agentSessionRef: ref, workerId, workspaceId: before.workspaceId });
      expect(after.optionSpec.find(({ id }) => id === 'model')?.current).toBe(model);
    };
    await expect.poll(state, { timeout: 40_000 }).toMatchObject({ state: 'available' });
    const original = await current();
    assertIdentity(original, original, hubModel);
    await effective(hubModel, []);
    expect(readLines('new')).toEqual([ref]);

    const transition = async (attempt: number, from: string, target: string, injected: string[], body: { model: string } | { restore: true }, reject = false) => {
      const before = await journal();
      expect(await post(modelSwitch, body)).toMatchObject({ state: 'restarting' });
      await expect.poll(() => readLines('requested').at(attempt - 1), { timeout: 20_000 }).toBe(target);
      expect(JSON.parse(readLines('loads')[attempt - 1]!)).toEqual({ ref, injected, grant: injected.length > 0 });
      assertIdentity(await current(), original, from);
      expect((await request(`${session}/prompt`, { text: 'must not enqueue during a restart' })).ok()).toBe(false);
      expect((await request(modelSwitch, { model: target })).ok()).toBe(false);
      expect((await request(`${session}/options`, { optionId: 'model', value: from, confirm: true })).ok()).toBe(false);
      expect(await journal()).toEqual(before);
      writeFileSync(`${gate}.${reject ? 'reject' : 'allow'}-${attempt}`, 'go\n');
      await expect.poll(state, { timeout: 40_000 }).toMatchObject({ state: reject ? 'unknown' : 'available' });
      assertIdentity(await current(), original, reject ? from : target);
      const after = await journal();
      expect(reject ? after : conversation(after)).toEqual(reject ? before : conversation(before));
      expect(readLines('new')).toEqual([ref]);
    };
    await transition(1, hubModel, nativeModel, [], { model: nativeModel });
    await effective(nativeModel, [hubModel]);
    // A strict restart into a Hub provider also starts a real new catalog generation.
    // Only its independent modern ready evidence can enable a subsequent relay hot switch.
    const peer = `hub-peer-${slug}/model`;
    const secondary = await post<{ id: string }>('/api/providers', {
      slug: `peer-${slug}`, name: 'Second isolated model source', scope: 'hub', protocol: 'openai-chat',
      baseUrl: 'http://127.0.0.1:1/v1', models: [{ id: 'model' }], routing: 'hub', apiKey: 'second-fixture-key'
    });
    providerIds.push(secondary.id);
    await transition(2, nativeModel, hubModel, [hubModel, peer], { model: hubModel });
    await expect.poll(state).toMatchObject({ state: 'available', hotSource: hubModel, hotModels: expect.arrayContaining([peer]) });
    await transition(3, hubModel, nativeModel, [], { model: nativeModel }, true);
    expect((await request(`${session}/prompt`, { text: 'must not enqueue while unknown' })).ok()).toBe(false);
    await transition(4, hubModel, hubModel, [hubModel, peer], { restore: true });
    await effective(hubModel, [hubModel, nativeModel]);
    expect((await read<{ sessions: Row[] }>(`/api/projects/${project.id}/canvas`)).sessions.map((row) => row.id)).toEqual([id]);
    expect(readLines('requested')).toEqual([nativeModel, hubModel, nativeModel, hubModel]);
  } finally {
    try {
      for (const providerId of providerIds) {
        const response = await page.request.delete(`/api/providers/${encodeURIComponent(providerId)}`, { headers });
        expect(response.ok(), `provider cleanup: ${response.status()} ${await response.text()}`).toBe(true);
      }
    } finally {
      stopFakeWorker();
      rmSync(root, { recursive: true, force: true });
    }
  }
});
