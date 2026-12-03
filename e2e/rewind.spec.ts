import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { loginByApi } from './login.ts';
import { e2eWorkerPath, e2eWorkerRoots } from './isolation.ts';
import { expectDraft } from './composer-draft.ts';

/**
 * ADR 0027 阶段 4：回滚到某条消息（「⋯ → 从这里重来」），远端 Worker 上真的 git worktree。
 * 1) 长期工作目录：只能回滚对话，文件选项灰掉并写明原因；
 * 2) 临时 git 工作目录：文件回滚不可用；只回滚对话并保留所有文件；
 * 3) 非 git 临时目录：任务结束时目录里还有文件 → 保留并在清理记录写明原因，清空后才删。
 */
const SHOTS = join(tmpdir(), 'shots/git-workflow/4-rollback');
const FAKE = resolve('packages/adapters/acp/test-fixtures/fake-agent.mjs');

type Entry = { seq: number; kind?: string; event?: { kind?: string; delta?: string; deliveryId?: string; outcome?: string } };
const kindOf = (entry: Entry) => entry.kind ?? entry.event?.kind;
async function events(page: Page, sid: string): Promise<Entry[]> {
  return (await (await page.request.get(`/api/sessions/${sid}/events`)).json()) as Entry[];
}

async function waitTurns(page: Page, sid: string, count: number): Promise<void> {
  for (let i = 0; i < 120; i++) {
    if ((await events(page, sid)).filter((entry) => kindOf(entry) === 'ended').length >= count) return;
    await page.waitForTimeout(250);
  }
  throw new Error(`等不到 ${count} 轮结束：${JSON.stringify(await events(page, sid)).slice(-2000)}`);
}

test('从这里重来：只回滚对话，文件不变；非 git 临时目录有文件就保留', async ({ page, baseURL }) => {
  test.setTimeout(180_000);
  mkdirSync(SHOTS, { recursive: true });
  await loginByApi(page);
  const csrf = (await page.context().cookies()).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
  const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
  const code = ((await (await page.request.post('/api/workers/pairing', { data: {}, headers })).json()) as { code: string }).code;
  const hubUrl = `${baseURL!.replace(/^http/, 'ws')}/worker`;
  const state = mkdtempSync(join(tmpdir(), 'hub-e2e-rewind-'));
  const PATH = e2eWorkerPath();
  const label = `e2e 回滚机器 ${Date.now().toString(36)}`;
  const enrolled = spawnSync(process.execPath, ['apps/worker/src/enroll.ts'], { env: { PATH, HUB_URL: hubUrl, HUB_PAIR: code, WORKER_LABEL: label }, encoding: 'utf8' });
  expect(enrolled.status).toBe(0);
  const [workerId = '', credential = ''] = enrolled.stdout.trim().split('\n');

  const root = mkdtempSync(join(tmpdir(), 'e2e-rewind-'));
  const dir = join(root, 'demo');
  const plain = join(root, 'plain');
  const bare = join(root, 'origin.git');
  mkdirSync(dir);
  mkdirSync(plain);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@x', ...args], { cwd, encoding: 'utf8' });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), '# demo\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'init');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  git(dir, 'remote', 'add', 'origin', bare);
  git(dir, 'push', '-q', 'origin', 'main');
  let worker: ChildProcess | null = null;
  try {
    worker = spawn(process.execPath, ['apps/worker/src/main.ts'], {
      env: {
        PATH, HOME: state, HUB_URL: hubUrl, HUB_WORKER_CREDENTIAL: credential, WORKER_ID: workerId, WORKER_ORIGIN: 'remote', WORKER_LABEL: label,
        WORKER_ROOTS: `${tmpdir()}:${e2eWorkerRoots()}`, WORKER_STATE_DIR: state, WORKER_RUNTIMES_DIR: join(state, 'runtimes'), WORKER_MODEL_CHECK: '0',
        ACP_AGENTS: JSON.stringify([{ id: 'fakeacp', label: '假 ACP', command: process.execPath, args: [FAKE], listModelsArgs: [FAKE, '--models'] }])
      },
      stdio: 'ignore'
    });
    for (let i = 0; i < 60; i++) {
      const workers = (await (await page.request.get('/api/workers')).json()) as Array<{ id?: string; workerId?: string; state: string }>;
      if (workers.some((w) => (w.workerId ?? w.id) === workerId && w.state === 'online')) break;
      await page.waitForTimeout(500);
    }
    const project = (await (await page.request.post('/api/projects', { data: { name: `e2e 回滚 ${Date.now().toString(36)}`, rootPath: dir, workerId }, headers })).json()) as { id: string };
    const newTask = async (projectId: string, title: string) => ((await (await page.request.post('/api/tasks', { data: { projectId, title }, headers })).json()) as { id: string }).id;
    const temp = async (projectId: string, taskId: string) => {
      const r = await page.request.post(`/api/projects/${projectId}/workspaces`, { data: { kind: 'temporary', taskId, workerId }, headers });
      expect(r.ok(), await r.text()).toBe(true);
      return (await r.json()) as { id: string; path: string; branch: string | null; state: string };
    };
    const derive = async (taskId: string, workspaceId?: string) => {
      const r = await page.request.post('/api/sessions/derive', { data: { taskId, agentId: 'fakeacp', model: '', ...(workspaceId ? { workspaceId } : {}) }, headers });
      expect(r.ok(), await r.text()).toBe(true);
      return ((await r.json()) as { id: string }).id;
    };
    const say = async (sid: string, text: string, turns: number) => {
      expect((await page.request.post(`/api/sessions/${sid}/prompt`, { data: { text }, headers })).ok()).toBe(true);
      await waitTurns(page, sid, turns);
    };
    const promptSeqs = async (sid: string) => (await events(page, sid)).filter((entry) => kindOf(entry) === 'prompt').map((entry) => entry.seq);

    // ── 1. 长期工作目录（项目目录）：文件选项灰掉，写明原因 ──
    const t0 = await newTask(project.id, '长期');
    const s0 = await derive(t0);
    await say(s0, 'please-write:long.txt=one', 1);
    const [p0 = 0] = await promptSeqs(s0);
    const pre0 = (await (await page.request.get(`/api/sessions/${s0}/rewind?promptSeq=${p0}`)).json()) as { filesAllowed: boolean; filesBlocked: string };
    expect(pre0.filesAllowed).toBe(false);
    expect(pre0.filesBlocked).toMatch(/临时工作目录/);
    const refused = await page.request.post(`/api/sessions/${s0}/rewind`, { data: { promptSeq: p0, files: true }, headers });
    expect(refused.status()).toBe(409);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/#/p/${project.id}/focus/${s0}`);
    await page.getByTestId('msg-menu').first().click();
    await page.getByTestId('msg-rewind').click();
    const d0 = page.getByTestId('rewind-dialog');
    await expect(d0.getByTestId('rewind-files')).toBeDisabled();
    await expect(d0.getByTestId('rewind-files-note')).toContainText('临时工作目录');
    await page.screenshot({ path: join(SHOTS, 'dialog-long-lived-390.png') });
    // 第一条消息之前的 fork 点是 0；通过真实点击创建，并验证子会话能实际送达一轮。
    expect(p0).toBe(1);
    const firstRewind = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/rewind'));
    await d0.getByTestId('rewind-go').click();
    const firstResponse = await firstRewind;
    expect(firstResponse.status(), await firstResponse.text()).toBe(201);
    const firstChild = (await firstResponse.json() as { session: { id: string; origin: unknown } }).session;
    const expectedOrigin = { kind: 'fork', fromSessionId: s0, atSeq: 0 };
    expect(firstChild.origin).toEqual(expectedOrigin);
    const fetched = await page.request.get(`/api/sessions/${firstChild.id}`);
    expect(fetched.status(), await fetched.text()).toBe(200);
    expect((await fetched.json() as { origin: unknown }).origin).toEqual(expectedOrigin);
    const canvasResponse = await page.request.get(`/api/projects/${project.id}/canvas`);
    expect(canvasResponse.status(), await canvasResponse.text()).toBe(200);
    const canvas = await canvasResponse.json() as { edges: unknown[] };
    expect(canvas.edges).toContainEqual({ kind: 'fork', fromSessionId: s0, toSessionId: firstChild.id, atSeq: 0 });
    const sent = await page.request.post(`/api/sessions/${firstChild.id}/prompt`, { data: { text: 'please-history' }, headers });
    expect(sent.ok(), await sent.text()).toBe(true);
    const delivery = await sent.json() as { deliveryId: string };
    expect(delivery.deliveryId).toBeTruthy();
    await expect.poll(async () => (await events(page, firstChild.id)).some((entry) => entry.event?.kind === 'ended' && entry.event.deliveryId === delivery.deliveryId && entry.event.outcome === 'done'), { timeout: 30_000 }).toBe(true);
    const childEvents = await events(page, firstChild.id);
    expect(childEvents.some((entry) => entry.event?.kind === 'text' && entry.event.delta?.includes('history:forked-at='))).toBe(true);
    await expect.poll(async () => {
      const response = await page.request.get(`/api/sessions/${firstChild.id}/deliveries`);
      expect(response.ok(), await response.text()).toBe(true);
      const rows = await response.json() as { id: string; state: string }[];
      return rows.find((row) => row.id === delivery.deliveryId)?.state;
    }, { timeout: 30_000 }).toBe('delivered');
    expect(readFileSync(join(dir, 'long.txt'), 'utf8')).toBe('one\n');

    // ── 2. 临时工作目录：文件回滚被服务端拒绝，但仍可从第二条重来 ──
    const t1 = await newTask(project.id, '临时');
    const w1 = await temp(project.id, t1);
    const s1 = await derive(t1, w1.id);
    await say(s1, 'please-write:a.txt=one', 1);
    await say(s1, 'please-write:b.txt=two', 2);
    expect(existsSync(join(w1.path, 'b.txt'))).toBe(true);
    const [, p2 = 0] = await promptSeqs(s1);
    const pre1 = (await (await page.request.get(`/api/sessions/${s1}/rewind?promptSeq=${p2}`)).json()) as { filesAllowed: boolean; filesBlocked: string };
    expect(pre1.filesAllowed).toBe(false);
    expect(pre1.filesBlocked).toBeTruthy();
    const refused1 = await page.request.post(`/api/sessions/${s1}/rewind`, { data: { promptSeq: p2, files: true }, headers });
    expect(refused1.status()).toBe(409);
    expect(readFileSync(join(w1.path, 'a.txt'), 'utf8')).toContain('one');
    expect(readFileSync(join(w1.path, 'b.txt'), 'utf8')).toContain('two');
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: width > 500 ? 860 : 844 });
      await page.goto(`/#/p/${project.id}/focus/${s1}`);
      await page.reload();
      await page.getByTestId('msg-menu').nth(1).click();
      await page.screenshot({ path: join(SHOTS, `menu-${width}.png`) });
      await page.getByTestId('msg-rewind').click();
      const dialog = page.getByTestId('rewind-dialog');
      await expect(dialog.getByTestId('rewind-files')).toBeDisabled();
      await expect(dialog.getByTestId('rewind-files-note')).toHaveText(pre1.filesBlocked);
      await expect(dialog.getByRole('radio', { name: /只回滚会话/ })).toBeChecked();
      await page.screenshot({ path: join(SHOTS, `dialog-temporary-${width}.png`) });
      if (width === 390) {
        const overflow = await dialog.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
        expect(overflow).toBe(false);
        const created = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/rewind'));
        await dialog.getByTestId('rewind-go').click();
        const res = await created;
        expect(res.status(), await res.text()).toBe(201);
        const out = (await res.json()) as { session: { id: string; origin: { kind: string; fromSessionId: string; atSeq: number } }; files: null };
        expect(out.session.origin).toEqual({ kind: 'fork', fromSessionId: s1, atSeq: p2 - 1 });
        expect(out.files).toBeNull();
        // 新会话打开，原消息在输入框里
        await expect(page).toHaveURL(new RegExp(out.session.id));
        await expectDraft(page.getByRole('textbox', { name: '发送消息' }).last(), 'please-write:b.txt=two');
        expect(readFileSync(join(w1.path, 'b.txt'), 'utf8')).toContain('two');
        expect(readFileSync(join(w1.path, 'a.txt'), 'utf8')).toContain('one');
        // 原会话一个字没少，只多了一条记号
        expect(await promptSeqs(s1)).toContain(p2);
        await expect(page.getByTestId('fork-divider')).toBeVisible();
        await page.screenshot({ path: join(SHOTS, `after-rewind-${width}.png`) });
      } else {
        await page.keyboard.press('Escape');
      }
    }

    // 继续到别处时不能提交 WIP；无 WIP 的交接仍可用。
    await page.goto(`/#/p/${project.id}/focus/${s1}`);
    await page.getByTestId('session-more-trigger').click();
    await page.getByTestId('session-more-actions').click();
    await page.getByRole('menuitem', { name: /换个地方继续/ }).click();
    const continueDialog = page.getByRole('dialog', { name: '换个地方继续' });
    await expect(continueDialog.getByTestId('continue-wip')).toBeDisabled();
    await expect(continueDialog.getByTestId('continue-wip')).not.toBeChecked();
    await expect(continueDialog.getByTestId('continue-wip-reason')).toContainText('改动会留在原来的工作目录');
    await continueDialog.getByRole('radio', { name: /新建临时工作目录/ }).click();
    const continued = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/continue'));
    await continueDialog.getByRole('button', { name: '不保存 WIP，继续' }).click();
    const continuedResponse = await continued;
    expect(continuedResponse.request().postDataJSON()).toMatchObject({ saveWip: false });
    expect(continuedResponse.status(), await continuedResponse.text()).toBe(201);
    expect(readFileSync(join(w1.path, 'a.txt'), 'utf8')).toContain('one');
    expect(readFileSync(join(w1.path, 'b.txt'), 'utf8')).toContain('two');

    // ── 3. 非 git 临时目录：有文件 → 任务结束保留并记原因；清空后才删 ──
    const plainProject = (await (await page.request.post('/api/projects', { data: { name: `e2e 非git ${Date.now().toString(36)}`, rootPath: plain, workerId }, headers })).json()) as { id: string };
    const t2 = await newTask(plainProject.id, '非 git');
    const w2 = await temp(plainProject.id, t2);
    writeFileSync(join(w2.path, 'notes.md'), 'keep me');
    expect((await page.request.patch(`/api/tasks/${t2}/status`, { data: { status: 'done' }, headers })).ok()).toBe(true);
    const sweep = async () => (await (await page.request.post(`/api/projects/${plainProject.id}/cleanup/sweep`, { headers })).json()) as { removed: string[]; kept: string[] };
    expect((await sweep()).kept).toEqual([w2.id]);
    expect(existsSync(join(w2.path, 'notes.md'))).toBe(true);
    const records = (await (await page.request.get(`/api/projects/${plainProject.id}/cleanup/records`)).json()) as { items: { action: string; reason: string }[] };
    expect(records.items[0]).toMatchObject({ action: 'kept' });
    expect(records.items[0]?.reason).toMatch(/不是 git 仓库，目录里还有 1 个文件/);
    rmSync(join(w2.path, 'notes.md'));
    expect((await sweep()).removed).toEqual([w2.id]);
    expect(existsSync(w2.path)).toBe(false);
  } finally {
    worker?.kill();
    await page.request.delete(`/api/workers/${encodeURIComponent(workerId)}`, { headers }).catch(() => undefined);
    rmSync(state, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
