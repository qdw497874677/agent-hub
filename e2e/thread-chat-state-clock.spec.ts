import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, test } from '@playwright/test';
import { ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { expectThreadOffer } from './thread-worker-ready.ts';

test.afterAll(() => stopFakeWorker());
for (const width of [1280, 390]) {
  test(`runtime clock survives reload and a queued next turn ${width}`, async ({ page, baseURL }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: 844 });
    const dir = mkdtempSync(join(tmpdir(), 'thread-chat-clock-'));
    try {
      await loginByApi(page);
      const shim = join(dir, 'codex-fixture');
      writeFileSync(shim, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 'codex-cli fixture'; exit 0; fi\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(resolve('packages/adapters/codex/test-fixtures/fake-app-server.mjs'))} "$@"\n`, { mode: 0o700 });
      const workerId = await ensureFakeWorker(page, baseURL!, 'other-acp', { env: { CODEX_COMMAND: shim, OPENAI_API_KEY: 'fixture-only', FAKE_CODEX_GATE_DIR: dir } });
      await expectThreadOffer(page.request, workerId, 'codex', 'gpt-5.1-codex');
      const csrf = (await page.context().cookies()).find(c => c.name === 'hub_csrf')!.value;
      const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
      const post = async (url: string, data: object) => { const r = await page.request.post(url, { data, headers }); expect(r.ok(), await r.text()).toBe(true); return r.json(); };
      const project = await post('/api/projects', { name: `Clock ${width}`, rootPath: dir, workerId }) as { id: string };
      const task = await post('/api/tasks', { projectId: project.id, title: 'Clock' }) as { id: string };
      const session = await post('/api/sessions/derive', { taskId: task.id, workerId, agentId: 'codex', model: 'gpt-5.1-codex' }) as { id: string };
      await page.goto(`/#/p/${project.id}/focus/${session.id}`);
      const first = await post(`/api/sessions/${session.id}/prompt`, { text: `clock-hold:clock${width}`, briefing: false }) as { deliveryId: string };
      await expect.poll(() => existsSync(join(dir, `hold-clock${width}.started`)), { timeout: 30_000 }).toBe(true);
      const start = async () => {
        const rows = await (await page.request.get(`/api/sessions/${session.id}/deliveries`)).json() as Array<{id:string; runtimeStartedAt?:number}>;
        return rows.find(row => row.id === first.deliveryId)?.runtimeStartedAt;
      };
      await expect.poll(start, { timeout: 30_000 }).toEqual(expect.any(Number));
      const initial = await start();
      const hint = page.getByTestId('turn-hint');
      await expect(hint).toContainText(/正在工作 · \d+ 秒/);
      await expect.poll(async () => Number((await hint.innerText()).match(/(\d+) 秒/)?.[1] ?? -1), { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
      await post(`/api/sessions/${session.id}/prompt`, { text: `clock-hold:next${width}`, briefing: false });
      await expect(page.getByTestId('queued-stack')).toContainText('排队中 1 条');
      await page.reload();
      await expect(hint).toContainText(/正在工作 · \d+ 秒/);
      expect(Number((await hint.innerText()).match(/(\d+) 秒/)?.[1])).toBeGreaterThanOrEqual(2);
      expect(await start()).toBe(initial);
      writeFileSync(join(dir, `hold-clock${width}.go`), '');
      await expect.poll(() => existsSync(join(dir, `hold-next${width}.started`)), { timeout: 30_000 }).toBe(true);
      const a = page.getByTestId('msg-user').filter({ hasText: `clock-hold:clock${width}` });
      const b = page.getByTestId('msg-user').filter({ hasText: `clock-hold:next${width}` });
      const completed = a.getByText(/^本轮结束 · 用时 \d+:\d{2}(?::\d{2})?$/);
      await expect(completed).toHaveCount(1);
      const frozen = await completed.innerText();
      await expect(b).not.toContainText('本轮结束 · 用时');
      await page.reload();
      await expect(completed).toHaveText(frozen);
      await expect(completed).toHaveCount(1);
      await expect(b).not.toContainText('本轮结束 · 用时');
    } finally {
      writeFileSync(join(dir, `hold-clock${width}.go`), '');
      writeFileSync(join(dir, `hold-next${width}.go`), '');
      stopFakeWorker();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
