import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';

// A real Hub and Worker speak ACP to a deterministic OpenCode-shaped fixture.
// 64 is the ready-frame choice limit; 65 and 108 must not lose model proof.
for (const count of [64, 65, 108]) {
  test(`ordinary OpenCode launch can switch with ${count} model choices`, async ({ page, baseURL }) => {
    test.setTimeout(150_000);
    const root = mkdtempSync(join(tmpdir(), 'ah-catalog-'));
    const gate = join(root, 'resume');
    const ref = `catalog-native-${count}`;
    const lines = (name: string): string[] => {
      const path = `${gate}.${name}`;
      return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean) : [];
    };
    try {
      await loginByApi(page);
      const origin = baseURL!;
      const workerId = await ensureFakeWorker(page, origin, 'opencode', {
        agentArgs: ['--session-ref', ref, '--model-resume-gate', gate, '--model-catalog-size', String(count)]
      });
      const csrf = (await page.context().cookies(origin)).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
      const headers = { origin, 'x-hub-csrf': csrf };
      const post = async <T>(path: string, data: unknown): Promise<T> => {
        const response = await page.request.post(path, { data, headers });
        expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
        return await response.json() as T;
      };
      const get = async <T>(path: string): Promise<T> => {
        const response = await page.request.get(path);
        expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
        return await response.json() as T;
      };
      const slug = `catalog-${randomUUID().slice(0, 8)}`;
      const hubModel = `hub-${slug}/model`;
      const target = 'fake/m2';
      await post('/api/providers', {
        slug, name: slug, scope: 'hub', protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:1/v1',
        models: [{ id: 'model' }], routing: 'hub', apiKey: 'fixture-key'
      });
      const project = await post<{ id: string }>('/api/projects', { name: slug, rootPath: root, workerId });
      const task = await post<{ id: string }>('/api/tasks', { projectId: project.id, title: slug });
      const { id } = await post<{ id: string }>('/api/sessions/derive', { taskId: task.id, agentId: 'opencode', model: hubModel });
      const session = `/api/sessions/${id}`;
      type Choice = { kind: 'value'; value: { value: string } } | { kind: 'group'; values: Array<{ value: string }> };
      type Row = { id: string; agentSessionRef: string; workerId: string; workspaceId: string; model: string; optionSpec: Array<{ id: string; current: unknown; choices: Choice[] }> };
      type Event = { event: { kind: string; deliveryId?: string; outcome?: string; delta?: string } };
      const current = () => get<Row>(session);
      const events = () => get<Event[]>(`${session}/events`);
      const state = () => get<{ state: string }>(`${session}/model-switch`);
      await expect.poll(() => get<{ state: string }>(`${session}/startup`), { timeout: 40_000 }).toMatchObject({ state: 'ready' });
      await expect.poll(state, { timeout: 40_000 }).toMatchObject({ state: 'available' });
      const before = await current();
      expect(before).toMatchObject({ id, agentSessionRef: ref, workerId, model: hubModel });
      expect(before.workspaceId).toBeTruthy();
      const model = before.optionSpec.find((option) => option.id === 'model');
      expect(model?.current).toBe(hubModel);
      expect(model?.choices).toHaveLength(count);
      expect(model?.choices.every((choice) => choice.kind === 'value')).toBe(true);
      const choices = model?.choices.flatMap((choice) => choice.kind === 'value' ? [choice.value.value] : choice.values.map((value) => value.value));
      expect(choices).toHaveLength(count);
      expect(choices).toContain(hubModel);
      expect(choices).toContain(target);
      expect(lines('new')).toEqual([ref]);

      // Reading the catalog and status must not restart, prompt or mutate the session.
      const beforeEvents = await events();
      const beforeCalls = lines('calls');
      expect(beforeCalls.map((line) => JSON.parse(line).method).filter((method) => method !== 'session/set_config_option')).toEqual(['session/new']);
      for (let i = 0; i < 3; i++) {
        expect(await current()).toEqual(before);
        expect(await state()).toMatchObject({ state: 'available' });
        await get(`${session}/startup`);
        await events();
      }
      await page.waitForTimeout(1000);
      expect(await current()).toEqual(before);
      expect(await events()).toEqual(beforeEvents);
      expect(lines('calls')).toEqual(beforeCalls);
      expect(lines('loads')).toEqual([]);
      expect(lines('requested')).toEqual([]);

      expect(await post(`${session}/model-switch`, { model: target })).toMatchObject({ state: 'restarting' });
      await expect.poll(() => lines('requested'), { timeout: 40_000 }).toEqual([target]);
      expect(lines('loads').map((line) => JSON.parse(line))).toEqual([{ ref, injected: [], grant: false }]);
      expect(await current()).toMatchObject({ id, agentSessionRef: ref, workerId, workspaceId: before.workspaceId, model: hubModel });
      writeFileSync(`${gate}.allow-1`, 'go\n');
      await expect.poll(state, { timeout: 40_000 }).toMatchObject({ state: 'available' });
      const after = await current();
      expect(after).toMatchObject({ id, agentSessionRef: ref, workerId, workspaceId: before.workspaceId, model: target });
      expect(after.optionSpec.find((option) => option.id === 'model')?.current).toBe(target);
      expect(lines('new')).toEqual([ref]);
      const conversation = (items: Event[]) => items.filter(({ event }) => event.kind !== 'commands');
      expect(conversation(await events())).toEqual(conversation(beforeEvents));
      const { deliveryId } = await post<{ deliveryId: string }>(`${session}/prompt`, { text: 'please-report-effective-model' });
      await expect.poll(async () => (await events()).some(({ event }) => event.kind === 'ended' && event.deliveryId === deliveryId && event.outcome === 'done'), { timeout: 40_000 }).toBe(true);
      expect((await events()).filter(({ event }) => event.kind === 'text').map(({ event }) => event.delta)).toEqual([`effective-model:${target}`]);
      expect((await get<{ sessions: Row[] }>(`/api/projects/${project.id}/canvas`)).sessions.map((row) => row.id)).toEqual([id]);
    } finally {
      stopFakeWorker();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
