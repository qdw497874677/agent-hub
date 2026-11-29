import { expect, request, test } from '@playwright/test';
import { ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';

const base = 'opencode-2.4.2';
const candidate = 'opencode-2.4.2-omo-slim-3.0.8';

type Release = { id: string; installable: boolean; activation: string };
type AssetState = {
  releases: Release[];
  available: boolean;
  installed: string[];
  operation: { id: string; releaseId: string; state: 'installing' | 'installed' } | null;
};
type Install = { requestId: string; releaseId: string };

test.afterAll(() => stopFakeWorker());

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  for (const outcome of ['ack', 'lost'] as const) {
    test(`${viewport.width}px: catalog and machine install ${outcome === 'ack' ? 'acknowledgement' : 'lost response reconciliation'}`, async ({ page, baseURL }) => {
      if (!baseURL) throw new Error('Playwright baseURL is required');
      await page.setViewportSize(viewport);
      await loginByApi(page);
      const workerId = await ensureFakeWorker(page, baseURL);
      const path = `/api/workers/${encodeURIComponent(workerId)}/runtime-assets`;

      // These requests reach the real isolated Hub and enrolled Worker, never the route mock.
      const catalogResponse = await page.request.get('/api/admin/runtime-assets');
      expect(catalogResponse.status()).toBe(200);
      expect(catalogResponse.headers()['cache-control']).toContain('no-store');
      const catalog = await catalogResponse.json() as { releases: Release[] };
      expect(catalog.releases).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: base, installable: true, activation: 'unsupported' }),
        expect.objectContaining({ id: candidate, installable: false, activation: 'unsupported' })
      ]));
      const actualResponse = await page.request.get(path);
      expect(actualResponse.status()).toBe(200);
      expect(actualResponse.headers()['cache-control']).toContain('no-store');
      const actual = await actualResponse.json() as AssetState;
      expect(actual).toMatchObject({ available: true, installed: [], operation: null, releases: catalog.releases });

      const anonymous = await request.newContext({ baseURL });
      try {
        expect([401, 403]).toContain((await anonymous.get('/api/admin/runtime-assets')).status());
        expect([401, 403]).toContain((await anonymous.get(path)).status());
        expect([401, 403]).toContain((await anonymous.post(path, { data: { requestId: 'anonymous-test', releaseId: base } })).status());
      } finally {
        await anonymous.dispose();
      }
      const csrf = (await page.context().cookies(baseURL)).find((cookie) => cookie.name === 'hub_csrf')?.value;
      expect(csrf).toBeTruthy();
      const rejected = await page.request.post(path, {
        headers: { origin: baseURL, 'x-hub-csrf': csrf! },
        data: { requestId: 'invalid-candidate', releaseId: candidate }
      });
      expect(rejected.status()).toBe(400);

      const accountBefore = await (await page.request.get('/api/auth/state')).json();
      const workerSnapshot = async () => {
        const workers = await (await page.request.get('/api/workers')).json() as Array<{ workerId: string; agentModels?: Array<{ agentId: string; provision?: unknown }>; runtimeJob?: unknown }>;
        const worker = workers.find((item) => item.workerId === workerId);
        expect(worker).toBeTruthy();
        return { agentModels: worker?.agentModels?.map(({ agentId, provision }) => ({ agentId, provision })), runtimeJob: worker?.runtimeJob };
      };
      const runtimeBefore = await workerSnapshot();

      await page.goto('/#/admin/assets');
      const catalogUi = page.getByTestId('runtime-assets-catalog');
      await expect(catalogUi.getByTestId('runtime-asset-release')).toHaveCount(catalog.releases.length);
      await expect(catalogUi.locator(`[data-release-id="${candidate}"]`)).toContainText('候选版本，暂不可安装');
      await expect(catalogUi.locator(`[data-release-id="${candidate}"]`)).toContainText('暂不支持在会话中启用');

      const posts: Install[] = [];
      const runtimeWrites: string[] = [];
      page.on('request', (req) => {
        if (req.method() !== 'GET' && new URL(req.url()).pathname.includes('/runtimes/')) runtimeWrites.push(req.url());
      });
      let settled = false;
      await page.route(`**${path}`, async (route) => {
        const req = route.request();
        if (req.method() === 'POST') {
          const input = req.postDataJSON() as Install;
          posts.push(input);
          if (outcome === 'lost') {
            await route.abort('connectionreset');
          } else {
            await route.fulfill({ status: 202, json: { ...actual, operation: { id: input.requestId, releaseId: input.releaseId, state: 'installing' } } });
          }
          return;
        }
        if (req.method() === 'GET') {
          const input = posts[0];
          await route.fulfill({ json: settled && input
            ? { ...actual, installed: [base], operation: { id: input.requestId, releaseId: input.releaseId, state: 'installed' } }
            : actual });
          return;
        }
        await route.continue();
      });

      await page.goto(`/#/machines/${encodeURIComponent(workerId)}/agent`);
      await expect(page.getByTestId('worker-tab-agent')).toHaveAttribute('aria-selected', 'true');
      const section = page.getByTestId('runtime-assets-machine');
      const candidateUi = section.locator(`[data-release-id="${candidate}"]`);
      await expect(candidateUi).toContainText('候选，暂不可安装');
      await expect(candidateUi).toContainText('暂不支持在会话中启用');
      await expect(candidateUi.getByRole('button')).toHaveCount(0);
      const install = page.getByTestId(`runtime-assets-install-${base}`);
      await expect(install).toBeEnabled();
      await install.click();
      await expect.poll(() => posts.length).toBe(1);
      expect(posts[0]).toEqual({ requestId: expect.any(String), releaseId: base });
      expect(posts[0]!.requestId).toMatch(/^[0-9a-f-]{36}$/);
      if (outcome === 'ack') {
        await expect(page.getByTestId('runtime-assets-operation')).toContainText('安装中');
      } else {
        await expect(page.getByTestId('runtime-assets-unknown')).toContainText(posts[0]!.requestId);
        await expect(install).toBeDisabled();
        const stored = await page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith('agent-hub:runtime-asset-pending:')));
        expect(stored.some(([, value]) => JSON.parse(value).requestId === posts[0]!.requestId)).toBe(true);
        await page.reload();
        await expect(page.getByTestId('runtime-assets-unknown')).toContainText(posts[0]!.requestId);
        await expect(install).toBeDisabled();
        await page.getByTestId('runtime-assets-refresh').click();
        await expect(page.getByTestId('runtime-assets-unknown')).toContainText(posts[0]!.requestId);
        expect(posts).toHaveLength(1);
      }

      settled = true;
      await expect(page.getByTestId('runtime-assets-refresh')).toBeEnabled();
      await page.getByTestId('runtime-assets-refresh').click();
      await expect(page.getByTestId('runtime-assets-operation')).toContainText('安装完成');
      await expect(page.getByTestId('runtime-assets-unknown')).toHaveCount(0);
      await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('agent-hub:runtime-asset-pending:')))).toEqual([]);
      await expect(install).toBeDisabled();
      await page.reload();
      await expect(page.getByTestId('runtime-assets-operation')).toContainText('安装完成');
      await expect(install).toBeDisabled();
      expect(posts).toHaveLength(1);
      expect(runtimeWrites).toEqual([]);
      expect(await (await page.request.get('/api/auth/state')).json()).toEqual(accountBefore);
      expect(await workerSnapshot()).toEqual(runtimeBefore);
      expect(await (await page.request.get(path)).json()).toEqual(actual);
    });
  }
}
