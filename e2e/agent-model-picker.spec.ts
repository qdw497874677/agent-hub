import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect, type Locator, type Page } from '@playwright/test';
import { loginByApi } from './login.ts';
import { hideSessionOptions, showSessionAgent, showSessionOptions } from './session-composer-controls.ts';
import { ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';

test.afterAll(() => stopFakeWorker());

async function settled(popup: Locator) {
  await expect(popup).toHaveCSS('opacity', '1');
}

async function holdPickerChunk(page: Page) {
  const url = /\/assets\/session-model-picker-panel-[\w-]+\.js$/;
  let requestCount = 0;
  let resume!: (fail: boolean) => void;
  let done!: () => void;
  const held = new Promise<boolean>((resolve) => { resume = resolve; });
  const finished = new Promise<void>((resolve) => { done = resolve; });
  await page.route(url, async (route) => {
    requestCount++;
    try {
      if (await held) await route.abort('failed');
      else await route.continue();
    } finally { done(); }
  });
  return {
    requests: () => requestCount,
    release: resume,
    finish: async (fail = false) => {
      await expect.poll(() => requestCount, { message: 'the picker must request its on-demand chunk', timeout: 5000 }).toBe(1);
      const response = fail ? undefined : page.waitForResponse(url, { timeout: 5000 });
      resume(fail);
      await finished;
      if (response) await (await response).finished();
      await page.unroute(url);
    },
  };
}

async function swipeList(page: Page, list: Locator) {
  const { x, y, width, height } = (await list.boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  const point = (i: number) => [{ x: Math.round(x + width / 2), y: Math.round(y + height * (0.8 - i * 0.05)) }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(0) });
  for (let i = 1; i <= 12; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point(i) });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

for (const width of [1280, 390]) {
  test.describe(`${width}px viewport`, () => {
  if (width === 390) test.use({ isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  test(`Agent 和模型：专注页与画布 ${width}px`, async ({ page, baseURL }, testInfo) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: 844 });
    await loginByApi(page);
    const csrf = (await page.context().cookies()).find((c) => c.name === 'hub_csrf')?.value ?? '';
    const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
    const workerId = await ensureFakeWorker(page, baseURL!);
    const dir = mkdtempSync(join(tmpdir(), 'agent-model-'));
    let releaseRead: (() => void) | undefined;
    let release: (() => void) | undefined;
    let chunk: Awaited<ReturnType<typeof holdPickerChunk>> | undefined;
    try {
      const project = await (await page.request.post('/api/projects', { data: { name: `Agent 模型 ${width} ${Date.now()}`, rootPath: dir, workerId }, headers })).json() as { id: string };
      const task = await (await page.request.post('/api/tasks', { data: { projectId: project.id, title: '模型选择' }, headers })).json() as { id: string };
      const created = await page.request.post('/api/sessions/derive', { data: { taskId: task.id, agentId: 'fakeacp', model: '' }, headers });
      expect(created.ok(), await created.text()).toBeTruthy();
      const session = await created.json() as { id: string };
      const writes: string[] = [];
      page.on('request', (request) => {
        const path = new URL(request.url()).pathname;
        if (request.method() === 'POST' && /\/api\/sessions\/(derive|[^/]+\/(options|prompt|agent-handoff))$/.test(path)) writes.push(path);
      });
      await page.route('**/api/workers', async (route) => {
        const result = await route.fetch();
        const workers = await result.json();
        const worker = workers.find((candidate: { workerId: string }) => candidate.workerId === workerId);
        worker.agentModels = [...(worker.agentModels ?? []), { agentId: 'another-acp', models: ['other/model'], defaultModel: 'other/model', readiness: { state: 'ready' }, nativeHandoff: true }];
        await route.fulfill({ response: result, json: workers });
      });
      let current = 'local/a';
      let saved = 'local/a';
      let effort = 'low';
      let revision = Date.now();
      let includeModel = true;
      const spec = () => [
        ...(includeModel ? [{ id: 'model', label: '模型', category: 'model', kind: 'select', current, choices: ['local/a', 'local/b', 'hub-demo/c', ...Array.from({ length: 10 }, (_, i) => `local/long-model-name-${i + 1}`)].map((value) => ({ kind: 'value', value: { value, label: value } })) }] : []),
        { id: 'effort', label: '思考强度', category: 'thought_level', kind: 'select', current: effort, choices: (current === 'local/b' ? ['low', 'high', 'max'] : ['low', 'high']).map((value) => ({ kind: 'value', value: { value, label: value } })) },
        { id: 'agent', label: '模式 Agent', category: 'agent', kind: 'select', current: 'build', choices: ['build', 'plan'].map((value) => ({ kind: 'value', value: { value, label: value } })) }
      ];
      // Render an OpenCode session without starting a real OpenCode runtime.
      const inject = (s: any) => ({ ...s, agentId: 'opencode', updatedAt: revision, model: saved, options: { ...s.options, model: saved, effort, agent: 'build' }, optionSpec: spec() });
      await page.route(`**/api/projects/${project.id}/canvas`, async (route) => {
        const result = await route.fetch();
        const body = await result.json();
        body.sessions = body.sessions.map((s: any) => s.id === session.id ? inject(s) : s);
        await route.fulfill({ response: result, json: body });
      });
      let reads = 0;
      let holdRead = false;
      await page.route(new RegExp(`/api/sessions/${session.id}$`), async (route) => {
        reads++;
        const result = await route.fetch();
        const body = inject(await result.json());
        if (holdRead) {
          holdRead = false;
          await new Promise<void>((resolve) => { releaseRead = resolve; });
        }
        await route.fulfill({ response: result, json: body }).catch(() => {});
      });
      let mode: 'delayed' | 'saved' | 'unconfirmed' | 'rejected' | 'mismatch' | 'stale' = 'delayed';
      let posts = 0;
      await page.route(`**/api/sessions/${session.id}/options`, async (route) => {
        const request = route.request().postDataJSON();
        if (request.optionId === 'effort') {
          effort = request.value;
          revision += 1000;
          const body = await (await page.request.get(`/api/sessions/${session.id}`)).json();
          await route.fulfill({ json: { state: 'confirmed', session: inject(body) } });
          return;
        }
        posts++;
        expect(request).toEqual({ optionId: 'model', value: mode === 'delayed' ? 'local/b' : 'local/a', confirm: true });
        const body = await (await page.request.get(`/api/sessions/${session.id}`)).json();
        if (mode === 'stale') {
          current = 'local/a';
          saved = 'local/a';
          const staleReceipt = inject(body);
          current = 'local/b';
          saved = 'local/b';
          revision += 1000;
          await new Promise<void>((resolve) => { release = resolve; });
          await route.fulfill({ json: { state: 'confirmed', session: staleReceipt } }).catch(() => {});
          return;
        }
        if (mode === 'delayed') {
          await new Promise<void>((resolve) => { release = resolve; });
          current = 'local/b';
          saved = 'local/b';
        }
        if (mode === 'saved') saved = 'local/a';
        await route.fulfill({ json: { state: mode === 'delayed' || mode === 'mismatch' ? 'confirmed' : mode, session: inject(body) } }).catch(() => {});
      });
      const focusUrl = `/#/p/${project.id}/focus/${session.id}`;
      chunk = await holdPickerChunk(page);
      await page.goto(focusUrl);
      const draft = page.getByLabel('发送消息');
      await draft.fill('保留草稿');
      const picker = page.getByTestId('session-model-trigger');
      const openCodeMark = 'svg[data-agent-mark="opencode"]';
      const compact = width < 640;
      const showOptions = async () => { if (compact) await showSessionOptions(page); };
      const hideOptions = async () => { if (compact) await hideSessionOptions(page); };
      await expect(picker).toContainText('a');
      await showOptions();
      await expect(page.getByRole('combobox', { name: '思考强度' })).toBeVisible();
      await expect(page.getByRole('combobox', { name: '模式 Agent' })).toBeVisible();
      await hideOptions();
      const dialog = page.getByRole('dialog', { name: '选择 Agent 与模型' });
      const search = dialog.getByRole('combobox');
      await test.step('首个鼠标/触控操作打开冷加载面板，意图预取不打开', async () => {
        expect(chunk!.requests()).toBe(0);
        const button = await picker.elementHandle();
        if (!compact) {
          await picker.hover();
          await expect.poll(chunk!.requests).toBe(1);
          await expect(picker).toHaveAttribute('aria-expanded', 'false');
        }
        await (compact ? picker.tap() : picker.click());
        await expect.poll(chunk!.requests).toBe(1);
        await expect(picker).toHaveAccessibleDescription('正在载入模型选择器…');
        await expect(picker).toHaveAttribute('aria-busy', 'true');
        await expect(dialog).toBeHidden();
        await chunk!.finish();
        await expect(dialog).toHaveCount(1);
        await expect(dialog).toBeVisible();
        await expect(compact ? dialog : search).toBeFocused();
        expect(await button?.evaluate((el) => el === document.querySelector('[data-testid="session-model-trigger"]'))).toBe(true);
        await expect(picker).not.toHaveAttribute('aria-busy');
        expect(writes).toEqual([]);
      });
      const row = (id: string) => dialog.getByRole('option').and(dialog.locator(`[data-model-id="${id}"]`));
      const countWholeRows = () => dialog.getByTestId('session-model-list').evaluate((list) => {
        const bounds = list.getBoundingClientRect();
        const viewport = window.visualViewport!;
        return [...list.querySelectorAll('[role=option]')].filter((item) => {
          const r = item.getBoundingClientRect();
          return r.height >= 44 && r.top >= Math.max(bounds.top, viewport.offsetTop) - 0.1
            && r.bottom <= Math.min(bounds.bottom, viewport.offsetTop + viewport.height) + 0.1;
        }).length;
      });
      await expect(dialog.getByTestId('session-model-current')).toContainText('当前会话：');
      await expect(dialog).toContainText('本机 · local');
      await expect(dialog).toContainText('Hub · hub-demo');
      await expect(row('hub-demo/c')).toContainText('新建会话');
      await expect(dialog).toHaveAttribute('data-side', 'top');
      await expect.poll(countWholeRows).toBeGreaterThanOrEqual(4);
      await settled(dialog);
      await page.screenshot({ path: testInfo.outputPath(`focus-open-${width}.png`) });
      if (compact) {
        const send = page.getByRole('button', { name: '发送', exact: true });
        const bounds = (await send.boundingBox())!;
        await page.touchscreen.tap(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      } else {
        await search.press('ArrowDown');
        await search.press('ArrowDown');
        await expect(row('local/b')).toHaveAttribute('data-highlighted', '');
        await expect(row('local/b')).not.toHaveAttribute('data-current');
        await expect(row('local/a')).not.toHaveAttribute('data-current');
        await expect(row('local/a')).toContainText('最近报告');
        await search.evaluate((input) => {
          input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
          for (const key of ['Enter', 'Escape']) input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, isComposing: true }));
          input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
        });
        await expect(dialog).toBeVisible();
        expect(writes).toEqual([]);
        await search.press('Escape');
      }
      await expect(dialog).toBeHidden();
      await expect(picker).toBeFocused();
      await test.step('冷加载取消、失败和恢复保留草稿且不发请求', async () => {
        const reset = async () => {
          chunk = await holdPickerChunk(page);
          await page.reload();
          await draft.fill('保留草稿');
          await expect(picker).toContainText('a');
          expect(chunk.requests()).toBe(0);
          return chunk;
        };
        const held = await reset();
        if (compact) {
          await picker.tap();
          await expect(picker).toHaveAttribute('aria-busy', 'true');
          await expect.poll(held.requests).toBe(1);
          const send = (await page.getByRole('button', { name: '发送', exact: true }).boundingBox())!;
          await page.touchscreen.tap(send.x + send.width / 2, send.y + send.height / 2);
        } else {
          await picker.press('Enter');
          await expect(picker).toHaveAttribute('aria-busy', 'true');
          await page.keyboard.press('Escape');
        }
        await expect(picker).toHaveAttribute('aria-expanded', 'false');
        if (!compact) {
          await expect(picker).toBeFocused();
          await picker.press('Space');
          await expect(picker).toHaveAttribute('aria-busy', 'true');
          await page.keyboard.press('Tab');
          await expect(page.getByRole('combobox', { name: '思考强度' })).toBeFocused();
          await expect(picker).toHaveAttribute('aria-expanded', 'false');
          await picker.press('Enter');
          await expect(picker).toHaveAttribute('aria-busy', 'true');
          await page.goto(`/#/p/${project.id}/canvas`);
          await expect(draft).toBeHidden();
        }
        await held.finish();
        await expect(dialog).toBeHidden();
        if (!compact) await page.goto(focusUrl);
        await expect(draft).toHaveValue('保留草稿');
        await expect(picker).toHaveAttribute('aria-expanded', 'false');
        expect(writes).toEqual([]);

        if (compact) {
          // A closed loading mask must not swallow the next genuine tap.
          await picker.tap({ timeout: 5000 });
          await expect(dialog).toBeVisible();
          await page.keyboard.press('Escape');
          await expect(dialog).toBeHidden();
        } else {
          const failed = await reset();
          await picker.press('Enter');
          await expect(picker).toHaveAttribute('aria-busy', 'true');
          await failed.finish(true);
          await expect(picker).toHaveAccessibleDescription(/模型选择器未载入.*保留草稿/);
          await expect(picker).toContainText('未载入');
          await expect(picker).toHaveAttribute('aria-expanded', 'false');
          await expect(picker).toBeFocused();
          await expect(draft).toHaveValue('保留草稿');
          await expect(dialog).toBeHidden();
          expect(writes).toEqual([]);

          const recovered = await reset();
          await picker.press('Space');
          await expect(picker).toHaveAttribute('aria-busy', 'true');
          await recovered.finish();
          await expect(dialog).toHaveCount(1);
          await expect(search).toBeFocused();
          await page.keyboard.press('Escape');
          await expect(dialog).toBeHidden();
          await expect(picker).toBeFocused();
        }
      });
      if (!compact) {
        await picker.press('Enter');
        await expect(search).toBeFocused();
        const firstStar = dialog.getByRole('button', { name: /^(取消收藏|收藏) .+/ }).first();
        await expect(firstStar).toBeEnabled();
        const focusPath: string[] = [];
        const recordFocus = async () => focusPath.push(await page.evaluate(() => {
          const el = document.activeElement;
          return `${el?.tagName ?? 'none'} ${el?.getAttribute('aria-label') ?? ''}`.trim();
        }));
        await recordFocus();
        await search.press('Tab');
        await expect(firstStar).toBeFocused();
        await recordFocus();
        // Each model has its own star. Tab through them rather than assuming
        // the search input is the last focusable element in the popover.
        const effortControl = page.getByRole('combobox', { name: '思考强度' });
        const maxTabs = await dialog.getByRole('button', { name: /^(取消收藏|收藏) .+/ }).count() + 2;
        // The exit animation keeps the panel visible after keyboard focus has
        // already reached the next composer control. Do not Tab past it.
        for (let i = 0; i < maxTabs && await page.evaluate(() => !!document.activeElement?.closest('[data-testid="session-model-picker"]')); i++) {
          await page.keyboard.press('Tab');
          await recordFocus();
        }
        await testInfo.attach('model-picker-tab-focus', { body: focusPath.join('\n'), contentType: 'text/plain' });
        await expect(dialog).toBeHidden();
        await expect(effortControl, focusPath.join(' → ')).toBeFocused();
        expect(writes).toEqual([]);
        await picker.press('Enter');
        await expect(search).toBeFocused();
        await page.keyboard.press('Tab');
        await expect(firstStar).toBeFocused();
        await page.keyboard.press('Escape');
        await expect(dialog).toBeHidden();
        await expect(picker).toBeFocused();
        expect(writes).toEqual([]);
      }
      await picker.click();
      await row('local/a').click();
      await expect(picker).toBeFocused();
      await picker.click();
      await page.keyboard.press('Escape');
      await expect(picker).toBeFocused();
      expect(writes).toEqual([]);
      await expect(draft).toHaveValue('保留草稿');
      await picker.click();
      if (width < 640) await expect(search).not.toBeFocused();
      else await expect(search).toBeFocused();
      await search.fill('local/b');
      await search.press('ArrowDown');
      await search.press('Enter');
      const notice = page.getByTestId('option-feedback').filter({ hasText: '模型：' });
      await expect(notice).toHaveAttribute('data-state', 'pending');
      await expect(picker).toContainText('a');
      await expect(draft).toHaveValue('保留草稿');
      await picker.click();
      await expect(dialog.getByTestId('session-model-current')).toContainText('local/a');
      await expect(dialog.getByTestId('session-model-next')).toContainText('等待切换回执：local/b');
      await expect(row('local/a')).not.toHaveAttribute('data-current');
      await expect(row('local/b')).toBeDisabled();
      await expect.poll(countWholeRows).toBeGreaterThanOrEqual(2);
      await settled(dialog);
      await page.screenshot({ path: testInfo.outputPath(`focus-pending-${width}.png`) });
      await page.keyboard.press('Escape');
      holdRead = true;
      release?.();
      await expect(notice).toHaveCount(0);
      await expect(picker).toContainText('b');
      await expect.poll(() => releaseRead !== undefined).toBe(true);
      await showOptions();
      await page.getByRole('combobox', { name: '思考强度' }).selectOption('high');
      await expect(page.getByRole('combobox', { name: '思考强度' })).toHaveValue('high');
      releaseRead?.();
      await expect(page.getByRole('combobox', { name: '思考强度' }).locator('option[value="max"]')).toHaveCount(1);
      await expect(page.getByRole('combobox', { name: '思考强度' })).toHaveValue('high');
      await hideOptions();
      mode = 'saved';
      await picker.click();
      await row('local/a').click();
      await expect(notice).toHaveAttribute('data-state', 'saved');
      await expect(notice).toContainText('供下次启动使用');
      await expect(picker).toContainText('b');
      await expect(page.getByTestId('model-observation')).toContainText('最近报告的模型：local/b；保存的启动模型：local/a');
      current = 'local/a';
      revision += 1000;
      await showOptions();
      await page.getByRole('combobox', { name: '思考强度' }).selectOption('high');
      await expect(page.getByRole('combobox', { name: '思考强度' })).toHaveValue('high');
      await hideOptions();
      // A newer runtime observation can supersede a historic saved action.
      await page.goto(`/#/p/${project.id}/canvas`);
      await page.goto(`/#/p/${project.id}/focus/${session.id}`);
      await expect(picker).toContainText('a');
      await expect(draft).toHaveValue('保留草稿');
      current = 'local/b';
      revision += 1000;
      await page.goto(`/#/p/${project.id}/canvas`);
      await page.goto(`/#/p/${project.id}/focus/${session.id}`);
      await expect(picker).toContainText('b');
      mode = 'rejected';
      await picker.click();
      await row('local/a').click();
      await expect(notice).toHaveAttribute('data-state', 'rejected');
      await expect(picker).toContainText('b');
      mode = 'stale';
      release = undefined;
      await picker.click();
      await row('local/a').click();
      await expect.poll(() => release !== undefined).toBe(true);
      await page.goto(`/#/p/${project.id}/canvas`);
      await page.goto(`/#/p/${project.id}/focus/${session.id}`);
      await expect(picker).toContainText('b');
      release?.();
      await expect(notice).toHaveCount(0);
      await expect(picker).toContainText('b');
      await showOptions();
      await expect(page.getByRole('combobox', { name: '思考强度' })).toHaveValue('high');
      await hideOptions();
      mode = 'mismatch';
      await picker.click();
      await row('local/a').click();
      await expect(notice).toHaveAttribute('data-state', 'unconfirmed');
      await picker.click();
      await expect(dialog.getByTestId('session-model-current')).toContainText('local/b');
      await expect(dialog.getByTestId('session-model-next')).toContainText('切换未确认：local/a');
      await expect(row('local/b')).not.toHaveAttribute('data-current');
      await expect(row('local/a')).toBeDisabled();
      await showSessionAgent(page, 'another-acp');
      await expect(picker.locator(openCodeMark)).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'another-acp · 不可用', pressed: true }).locator('[data-agent-mark="generic"]')).toBeVisible();
      const other = row('other/model');
      await expect(other).toBeDisabled();
      await expect(dialog.getByTestId('session-model-status')).toContainText('当前模型切换结果未确认');
      expect(writes.some((path) => path.endsWith('/agent-handoff'))).toBe(false);
      await page.keyboard.press('Escape');
      const beforeReads = reads;
      const beforePosts = posts;
      await page.getByRole('button', { name: '重新查看设置' }).click();
      await expect.poll(() => reads).toBeGreaterThan(beforeReads);
      expect(posts).toBe(beforePosts);
      await expect(notice).toContainText('最近读取到');
      await expect(draft).toHaveValue('保留草稿');
      await page.goto(`/#/p/${project.id}/canvas`);
      await expect(page.getByTestId('option-feedback').first()).toHaveAttribute('data-state', 'unconfirmed');
      const cardPicker = page.getByTestId('session-model-trigger').first();
      await expect(cardPicker).toContainText('b');
      await (compact ? cardPicker.tap() : cardPicker.click());
      await expect(row('local/a')).toBeEnabled();
      if (compact) await expect(dialog).toHaveAttribute('data-side', 'bottom');
      await settled(dialog);
      await page.screenshot({ path: testInfo.outputPath(`canvas-open-${width}.png`) });
      const list = dialog.getByTestId('session-model-list');
      const flowViewport = page.locator('.react-flow__viewport');
      const transform = await flowViewport.evaluate((el) => (el as HTMLElement).style.transform);
      if (compact) await swipeList(page, list);
      else {
        await list.hover();
        await page.mouse.wheel(0, 175);
      }
      await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeGreaterThan(20);
      expect(await flowViewport.evaluate((el) => (el as HTMLElement).style.transform)).toBe(transform);

      if (!compact) {
        // Apply a small canvas transform to exercise the live anchor without dismissing via a pointer outside.
        const before = (await dialog.boundingBox())!;
        await flowViewport.evaluate((el) => { (el as HTMLElement).style.translate = '0 50px'; });
        await expect.poll(async () => Math.abs((await dialog.boundingBox())!.y - before.y)).toBeGreaterThan(25);
        // A clipped anchor closes the panel without scrolling focus back into the clipped card.
        await flowViewport.evaluate((el) => { (el as HTMLElement).style.translate = '0 -1500px'; });
        await expect(dialog).toBeHidden();
        await expect(page.getByTestId('view-switch').locator('[aria-pressed="true"]:visible')).toBeFocused();
        await flowViewport.evaluate((el) => { (el as HTMLElement).style.translate = ''; });
      } else {
        await page.keyboard.press('Escape');
        await expect(cardPicker).toBeFocused();
      }

      const matrixWidths = compact ? [320, 390, 768] : [1280];
      for (const testWidth of matrixWidths) {
        await page.setViewportSize({ width: testWidth, height: testWidth === 320 ? 700 : 844 });
        for (const context of ['focus', 'canvas'] as const) {
          await page.goto(`/#/p/${project.id}/${context}${context === 'focus' ? `/${session.id}` : ''}`);
          const anchor = page.getByTestId('session-model-trigger').first();
          for (const theme of ['light', 'dark'] as const) {
            await page.emulateMedia({ colorScheme: theme });
            await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
            await (compact ? anchor.tap() : anchor.click());
            await settled(dialog);
            const ink = theme === 'light' ? 'rgb(31, 31, 31)' : 'rgb(238, 238, 238)';
            await expect(anchor.locator(openCodeMark)).toHaveCSS('fill', ink);
            const railMark = dialog.locator('[data-current-agent="true"]').locator(openCodeMark);
            await expect(railMark.locator('path').last()).toHaveCSS('fill', ink);
            await expect(railMark.locator('path').first()).toHaveCSS('fill-opacity', theme === 'light' ? '0.2' : '0.28');
            const bounds = (await dialog.boundingBox())!;
            expect(bounds.x).toBeGreaterThanOrEqual(7);
            expect(bounds.x + bounds.width).toBeLessThanOrEqual(testWidth - 7);
            expect(bounds.y).toBeGreaterThanOrEqual(0);
            expect(bounds.y + bounds.height).toBeLessThanOrEqual(testWidth === 320 ? 700 : 844);
            if (compact) {
              const agentButton = (await dialog.getByRole('group', { name: '浏览 Agent' }).getByRole('button').first().boundingBox())!;
              expect(agentButton.width).toBeGreaterThanOrEqual(44);
              expect(agentButton.height).toBeGreaterThanOrEqual(44);
              expect((await search.boundingBox())!.height).toBeGreaterThanOrEqual(44);
            }
            await page.screenshot({ path: testInfo.outputPath(`${testWidth}-${theme}-${context}-open.png`) });
            await search.fill('long-model-name-10');
            await expect(row('local/long-model-name-10')).toBeVisible();
            await expect(dialog.getByRole('option')).toHaveCount(1);
            await page.screenshot({ path: testInfo.outputPath(`${testWidth}-${theme}-${context}-search.png`) });
            await page.keyboard.press('Escape');
            await expect(dialog).toBeHidden();
          }
        }
      }
      includeModel = false;
      await page.reload();
      await expect(page.getByTestId('session-model-trigger').first()).toContainText('当前模型未确认');
      // An unknown current model cannot be switched in place, but other advertised Agents may still be offered.
      if (compact) {
        await page.setViewportSize({ width, height: 844 });
        await page.route('**/api/workers', (route) => route.fulfill({ status: 503, json: { error: { code: 'fixture' } } }));
        await page.goto(`/#/p/${project.id}/focus/${session.id}`);
        await page.reload();
        await draft.fill('目录失败时保留草稿');
        await picker.tap();
        await expect(dialog.getByTestId('session-model-status')).toContainText('无法读取机器的 Agent 和模型');
        await expect(dialog.getByRole('option')).toHaveCount(0);
        await expect(dialog.getByText('没有可选模型')).toBeVisible();
        await settled(dialog);
        await page.screenshot({ path: testInfo.outputPath('390-dark-focus-catalog-failure.png') });
        await expect(draft).toHaveValue('目录失败时保留草稿');
      }
    } finally {
      chunk?.release(false);
      releaseRead?.();
      release?.();
      await page.unrouteAll({ behavior: 'wait' });
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test('跨来源从原会话新建，不修改原设置或发送消息', async ({ page, baseURL }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await loginByApi(page);
    const csrf = (await page.context().cookies()).find((c) => c.name === 'hub_csrf')?.value ?? '';
    const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
    const workerId = await ensureFakeWorker(page, baseURL!);
    const dir = mkdtempSync(join(tmpdir(), 'agent-model-new-'));
    try {
      const post = async <T>(url: string, data: object): Promise<T> => {
        const response = await page.request.post(url, { headers, data });
        expect(response.ok(), await response.text()).toBe(true);
        return response.json();
      };
      const project = await post<{ id: string }>('/api/projects', { name: `新模型 ${width} ${Date.now()}`, rootPath: dir, workerId });
      const task = await post<{ id: string }>('/api/tasks', { projectId: project.id, title: '保留原任务' });
      type Session = { id: string; taskId: string; workspaceId: string; workerId: string; agentId: string; model: string };
      const source = await post<Session>('/api/sessions/derive', { taskId: task.id, agentId: 'fakeacp', model: 'fake/m1', workerId });
      expect(source.workspaceId).toBeTruthy();
      // 模拟截图中的「Hub 模型正在使用」，确认请求落到真实的假 ACP Worker 本机模型目录，不调用提供商。
      const mockCurrent = (item: Session) => item.id !== source.id ? item : {
        ...item,
        optionSpec: [{ id: 'model', label: '模型', category: 'model', kind: 'select', current: 'hub-demo/e2e', choices: ['hub-demo/e2e', 'fake/m2'].map((value) => ({ kind: 'value', value: { value, label: value } })) }]
      };
      await page.route(`**/api/projects/${project.id}/canvas`, async (route) => {
        const response = await route.fetch();
        const data = await response.json() as { sessions: Session[] };
        await route.fulfill({ response, json: { ...data, sessions: data.sessions.map(mockCurrent) } });
      });
      await page.route(`**/api/sessions/${source.id}`, async (route) => {
        const response = await route.fetch();
        await route.fulfill({ response, json: mockCurrent(await response.json()) });
      });
      const writes: Array<{ url: string; body: unknown }> = [];
      page.on('request', (request) => {
        const url = new URL(request.url()).pathname;
        if (request.method() === 'POST' && /\/api\/sessions\/(derive|[^/]+\/(prompt|options))$/.test(url)) writes.push({ url, body: request.postDataJSON() });
      });
      await page.goto(`/#/p/${project.id}/focus/${source.id}`);
      await page.getByLabel('发送消息').fill('原会话草稿');
      const openConfirmation = async () => {
        await page.getByTestId('session-model-trigger').click();
        const dialog = page.getByRole('dialog', { name: '选择 Agent 与模型' });
        await expect(dialog.getByTestId('session-model-current')).toContainText('hub-demo/e2e');
        const target = dialog.getByTestId('new-session-with-model').and(dialog.locator('[data-model-id="fake/m2"]'));
        await expect(target).toContainText('新建会话');
        await target.click();
        await expect(page.getByTestId('new-model-session-confirm')).toContainText('fake/m2');
      };
      await openConfirmation();
      const confirmation = page.getByTestId('new-model-session-confirm');
      await expect(confirmation).toContainText('原会话和草稿会保留');
      await confirmation.getByRole('button', { name: '取消', exact: true }).click();
      await expect(page.getByTestId('session-model-trigger')).toBeFocused();
      await expect(page.getByLabel('发送消息')).toHaveValue('原会话草稿');
      expect(writes).toEqual([]);
      await openConfirmation();
      await expect(confirmation.getByRole('button', { name: '新建会话', exact: true })).toBeEnabled();
      await page.screenshot({ path: testInfo.outputPath(`new-model-${width}.png`) });
      await confirmation.getByRole('button', { name: '新建会话', exact: true }).click();
      await expect.poll(() => new URL(page.url()).hash).toMatch(new RegExp(`^#/p/${project.id}/focus/(?!${source.id}$)[^/]+$`));
      const targetId = new URL(page.url()).hash.split('/').at(-1)!;
      expect(writes).toEqual([{ url: '/api/sessions/derive', body: { taskId: task.id, agentId: source.agentId, model: 'fake/m2', workerId, workspaceId: source.workspaceId } }]);
      const target = await (await page.request.get(`/api/sessions/${targetId}`)).json() as Session;
      expect(target).toMatchObject({ taskId: task.id, workerId, workspaceId: source.workspaceId, agentId: source.agentId, model: 'fake/m2' });
      const original = await (await page.request.get(`/api/sessions/${source.id}`)).json() as Session;
      expect(original.model).toBe('fake/m1');
      const events = await (await page.request.get(`/api/sessions/${targetId}/events`)).json() as Array<{ event: { kind: string } }>;
      expect(events.some(({ event }) => event.kind === 'prompt')).toBe(false);
      await page.goto(`/#/p/${project.id}/focus/${source.id}`);
      await expect(page.getByLabel('发送消息')).toHaveValue('原会话草稿');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  });
}
