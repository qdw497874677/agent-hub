import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, test } from '@playwright/test';
import { ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { expectThreadOffer } from './thread-worker-ready.ts';
import { loginByApi } from './login.ts';

test.afterAll(() => stopFakeWorker());
for (const width of [1280, 390]) {
  test(`managed turn timing survives reload and freezes on its own end ${width}`, async ({ page, baseURL }) => {
    test.skip(process.env.HUB_THREAD_MULTI_BINDING !== '1', 'requires explicit managed Thread enrollment');
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: 844 });
    const dir = mkdtempSync(join(tmpdir(), 'managed-clock-'));
    try {
      await loginByApi(page);
      const shim = join(dir, 'codex-fixture');
      writeFileSync(shim, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 'codex-cli fixture'; exit 0; fi\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(resolve('packages/adapters/codex/test-fixtures/fake-app-server.mjs'))} "$@"\n`, { mode: 0o700 });
      const workerId = await ensureFakeWorker(page, baseURL!, 'other-acp', { env: { CODEX_COMMAND: shim, OPENAI_API_KEY: 'fixture-only', FAKE_CODEX_GATE_DIR: dir } });
      await expectThreadOffer(page.request, workerId, 'codex', 'gpt-5.1-codex');
      const csrf = (await page.context().cookies()).find(c => c.name === 'hub_csrf')!.value;
      const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
      const post = async (url: string, data: object) => { const r = await page.request.post(url, { data, headers }); expect(r.ok(), await r.text()).toBe(true); return r.json(); };
      const project = await post('/api/projects', { name: `Managed clock ${width}`, rootPath: dir, workerId }) as { id: string };
      const workspace = await post(`/api/projects/${project.id}/workspaces`, { workerId, kind: 'long_lived', mode: 'link', path: dir }) as { id: string };
      const draftId = `clock-${width}`;
      const draft = { projectId: project.id, workspaceId: workspace.id, workerId, agentId: 'codex', model: 'gpt-5.1-codex', options: {}, text: `clock-hold:managed${width}`, attachmentIds: [] };
      const saved = await page.request.put(`/api/me/thread-drafts/${draftId}`, { headers, data: { baseRevision: 0, body: draft } });
      expect(saved.ok(), await saved.text()).toBe(true);
      const revision = (await saved.json()).draft.revision;
      const launched = await post('/api/threads/launch', { ...draft, revision, draftId, commandId: `clock-${width}` }) as { receipt: { threadId: string; turnId: string } };
      await expect.poll(() => existsSync(join(dir, `hold-managed${width}.started`)), { timeout: 30_000 }).toBe(true);
      await page.goto(`/#/threads/${launched.receipt.threadId}`);
      await expect(page.getByText(/运行中/)).toBeVisible({ timeout: 30_000 });
      await expect(page.getByText(/已用时 0:0[2-9]/)).toBeVisible({ timeout: 15_000 });
      await page.reload();
      await expect(page.getByText(/已用时 0:0[2-9]/)).toBeVisible({ timeout: 15_000 });
      writeFileSync(join(dir, `hold-managed${width}.go`), 'go');
      const finished = page.getByText(/本轮结束 · 用时/);
      await expect(finished).toBeVisible({ timeout: 30_000 });
      const frozen = await finished.innerText();
      await page.reload();
      await expect(finished).toHaveText(frozen, { timeout: 30_000 });
    } finally {
      writeFileSync(join(dir, `hold-managed${width}.go`), 'go');
      stopFakeWorker();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
