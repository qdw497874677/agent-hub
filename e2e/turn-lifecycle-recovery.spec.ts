import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { STALL_NOTICE_MARKER } from '@agent-hub/contract';
import { readHubLog, reservePort, spawnHub, stop } from '../apps/server/src/test-support/spawn.ts';

type Session = { id: string; status: string; workspaceId: string; agentSessionRef: string };
type Journal = { event: { kind: string; deliveryId?: string; text?: string; outcome?: string } };
type Delivery = { id: string; state: string };
const STALL_MS = 2_000;

for (const scenario of ['idle', 'slow', 'hub-restart', 'worker-restart'] as const) {
  const mobile = scenario === 'worker-restart';
  test.describe(scenario, () => {
    test.use({ viewport: { width: mobile ? 390 : 1280, height: 844 }, isMobile: mobile, hasTouch: mobile });
    test('回合证据与进程证据不会互相替代', async ({ page }, info) => {
      test.setTimeout(120_000);
      const root = mkdtempSync(join(tmpdir(), 'ah-turn-'));
      const data = join(root, 'data');
      const protocol = join(root, 'acp.jsonl');
      const proxy = join(root, 'proxy.mjs');
      const log = join(root, 'hub.log');
      const port = await reservePort();
      const origin = `http://127.0.0.1:${port}`;
      const calls = (method: string) => existsSync(protocol)
        ? readFileSync(protocol, 'utf8').split('\n').filter((name) => name === method).length : 0;
      // Emit genuine ACP initial commands metadata and count calls without logging any prompt payloads.
      writeFileSync(proxy, `import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const child = spawn(process.execPath, process.argv.slice(2), { stdio: ['pipe', 'pipe', 'inherit'] });
const metadata = new Set();
createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method) appendFileSync(${JSON.stringify(protocol)}, msg.method + '\\n');
  if (msg.method === 'session/new') metadata.add(msg.id);
  child.stdin.write(line + '\\n');
});
createInterface({ input: child.stdout }).on('line', line => {
  const msg = JSON.parse(line);
  process.stdout.write(line + '\\n');
  if (metadata.delete(msg.id) && msg.result?.sessionId) {
    setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.result.sessionId, update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'init', description: 'fixture' }] } } }) + '\\n'), 120);
  }
});
process.stdin.on('end', () => child.stdin.end());
child.on('exit', code => process.exit(code ?? 1));
`);
      const env = {
        PATH: process.env.PATH, HOME: root, TMPDIR: root, HUB_HOST: '127.0.0.1',
        HUB_PORT: String(port), HUB_DATA_DIR: data, HUB_STALL_MS: String(STALL_MS),
        HUB_SPAWN_WORKER: '0', HUB_TEST_ACCOUNT_FILE: join(root, 'test-account'),
        HUB_MAIL_PROVIDER: 'log', HUB_MAIL_OUTBOX: join(root, 'outbox.jsonl'), HUB_PUBLIC_URL: origin
      };
      const startHub = () => spawnHub(process.execPath, ['apps/server/src/main.ts'], { env, logFile: log });
      let hub = startHub();
      let worker: ReturnType<typeof spawnHub> | undefined;
      const waitHub = () => expect.poll(async () => {
        try { return (await page.request.get(`${origin}/api/health`)).status(); } catch { return 0; }
      }, { timeout: 30_000 }).toBe(200);
      try {
        await waitHub();
        const login = await page.request.post(`${origin}/api/auth/login`, { data: {
          email: 'test@agent-hub.local', password: readFileSync(join(root, 'test-account'), 'utf8').trim()
        } });
        expect(login.ok()).toBe(true);
        const csrf = (await page.context().cookies(origin)).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
        const request = (path: string, body: unknown) => page.request.post(`${origin}${path}`, { data: body, headers: { origin, 'x-hub-csrf': csrf } });
        const post = async <T>(path: string, body: unknown): Promise<T> => {
          const response = await request(path, body);
          expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
          return response.json() as Promise<T>;
        };
        const get = async <T>(path: string): Promise<T> => {
          const response = await page.request.get(`${origin}${path}`);
          expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
          return response.json() as Promise<T>;
        };
        const { code } = await post<{ code: string }>('/api/workers/pairing', {});
        const path = `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`;
        const hubUrl = `ws://127.0.0.1:${port}/worker`;
        const enrolled = spawnSync(process.execPath, ['apps/worker/src/enroll.ts'], {
          env: { PATH: path, HOME: root, HUB_URL: hubUrl, HUB_PAIR: code, WORKER_LABEL: 'turn-fixture' }, encoding: 'utf8'
        });
        expect(enrolled.status, enrolled.stderr).toBe(0);
        const [workerId, credential] = enrolled.stdout.trim().split('\n');
        expect(Boolean(workerId && credential)).toBe(true);
        const startWorker = () => spawnHub(process.execPath, ['apps/worker/src/main.ts'], { logFile: join(root, 'worker.log'), env: {
          PATH: path, HOME: root, TMPDIR: root, HUB_URL: hubUrl, HUB_WORKER_CREDENTIAL: credential,
          WORKER_ID: workerId, WORKER_ORIGIN: 'remote', WORKER_LABEL: 'turn-fixture', WORKER_ROOTS: root,
          WORKER_STATE_DIR: join(root, 'worker'), WORKER_RUNTIMES_DIR: join(root, 'runtimes'), WORKER_MODEL_CHECK: '0',
          ACP_AGENTS: JSON.stringify([{ id: 'opencode', label: '假 ACP', command: process.execPath,
            args: [proxy, resolve('packages/adapters/acp/test-fixtures/fake-agent.mjs'), '--gate-dir', root] }])
        } });
        const online = async () => (await get<Array<{ workerId?: string; id?: string; state: string }>>('/api/workers'))
          .some((row) => (row.workerId ?? row.id) === workerId && row.state === 'online');
        worker = startWorker();
        await expect.poll(online, { timeout: 40_000 }).toBe(true);
        const project = await post<{ id: string }>('/api/projects', { name: '回合生命周期', rootPath: root, workerId });
        const task = await post<{ id: string }>('/api/tasks', { projectId: project.id, title: '隔离测试' });
        const { id } = await post<Session>('/api/sessions/derive', { taskId: task.id, agentId: 'opencode', model: '' });
        const session = `/api/sessions/${id}`;
        const startup = () => get<{ state: string }>(`${session}/startup`);
        const row = () => get<Session>(session);
        const events = () => get<Journal[]>(`${session}/events`);
        const notices = async () => (await events()).filter(({ event }) => event.kind === 'diagnostic' && event.text?.startsWith(STALL_NOTICE_MARKER));
        const terminal = async (deliveryId: string) => (await events()).filter(({ event }) => event.kind === 'ended' && event.deliveryId === deliveryId);
        const deliveries = () => get<Delivery[]>(`${session}/deliveries`);
        await expect.poll(startup, { timeout: 30_000 }).toMatchObject({ state: 'ready' });
        await expect.poll(async () => (await events()).some(({ event }) => event.kind === 'commands')).toBe(true);
        const original = await row();
        expect(calls('session/new')).toBe(1);

        if (scenario === 'idle') {
          // Span two survey ticks, rather than passing because the first tick has not run yet.
          await new Promise((done) => setTimeout(done, STALL_MS * 2 + 300));
          expect(await notices()).toEqual([]);
          expect(await deliveries()).toEqual([]);
          expect(calls('session/prompt')).toBe(0);
          return;
        }

        const { deliveryId } = await post<{ deliveryId: string }>(`${session}/prompt`, { text: 'please-hold:round' });
        await expect.poll(() => existsSync(join(root, 'hold-round.started'))).toBe(true);
        await expect.poll(async () => (await notices()).length, { timeout: 15_000 }).toBe(1);
        expect(await terminal(deliveryId)).toEqual([]);
        expect(await deliveries()).toContainEqual(expect.objectContaining({ id: deliveryId, state: 'sending' }));
        if (scenario === 'hub-restart') {
          await stop(hub);
          hub = startHub();
          await waitHub();
          await expect.poll(online, { timeout: 40_000 }).toBe(true);
          await expect.poll(startup).toMatchObject({ state: 'untracked' });
          await expect.poll(async () => (await row()).status).toBe('running');
        }
        if (scenario === 'worker-restart') {
          await stop(worker);
          worker = undefined;
          await expect.poll(online, { timeout: 40_000 }).toBe(false);
          await expect.poll(async () => (await row()).status, { timeout: 40_000 }).toBe('interrupted');
          worker = startWorker();
          await expect.poll(online, { timeout: 40_000 }).toBe(true);
          await expect.poll(startup).toMatchObject({ state: 'untracked' });
          const queued = await post<{ deliveryId: string }>(`${session}/prompt`, { text: '仍应排队，不能重放原句' });
          expect((await row()).status).toBe('interrupted');
          await page.goto(`${origin}/#/p/${project.id}/focus/${id}`);
          const notice = page.getByTestId('turn-uncertain');
          await expect(notice).toContainText('结果待确认');
          await expect(notice).toContainText('新建空的临时目录');
          await expect(page.getByRole('button', { name: /^(停止|中断)(这一轮|回复)?$/ })).toHaveCount(0);
          await page.screenshot({ path: info.outputPath('cold-restart-mobile.png') });
          await page.reload();
          await expect(notice).toBeVisible();
          await page.goto(`${origin}/#/p/${project.id}/canvas`);
          const card = page.locator(`.react-flow__node-session[data-id="${id}"]`);
          await expect(card.getByTestId('card-turn-uncertain')).toContainText('结果待确认');
          await page.goto(`${origin}/#/p/${project.id}/list`);
          // Follow the existing task-detail route named in the notice, not an API shortcut.
          await page.getByRole('button', { name: '任务详情：隔离测试' }).click();
          await page.getByRole('button', { name: '开会话：隔离测试' }).click();
          const launch = page.getByRole('dialog', { name: '开始会话' });
          const agent = launch.locator('#derive-agent');
          if (!(await agent.isVisible())) await launch.getByTestId('derive-agent-section').getByRole('button', { name: /agent 与模型/ }).click();
          await agent.selectOption('opencode');
          await launch.getByTestId('ws-new-empty').click();
          const creating = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/sessions/derive' && response.request().method() === 'POST');
          await launch.getByRole('button', { name: '开始', exact: true }).click();
          const receipt = await creating;
          expect(receipt.status(), await receipt.text()).toBe(201);
          const independent = await receipt.json() as Session;
          expect(independent.id).not.toBe(id);
          expect(independent.workspaceId).not.toBe(original.workspaceId);
          await expect.poll(() => calls('session/new')).toBe(2);
          expect(await get<Journal[]>(`/api/sessions/${independent.id}/events`)).not.toContainEqual(expect.objectContaining({ event: expect.objectContaining({ kind: 'prompt' }) }));
          expect((await events()).filter(({ event }) => event.kind === 'ended')).toEqual([]);
          expect(await deliveries()).toEqual(expect.arrayContaining([
            expect.objectContaining({ id: deliveryId, state: 'sending' }),
            expect.objectContaining({ id: queued.deliveryId, state: 'queued' })
          ]));
        } else {
          await page.goto(`${origin}/#/p/${project.id}/focus/${id}`);
          await expect(page.getByText(new RegExp(`^${STALL_NOTICE_MARKER}`))).toBeVisible();
          await page.screenshot({ path: info.outputPath('slow-desktop.png') });
          writeFileSync(join(root, 'hold-round.go'), 'finish');
          await expect.poll(async () => (await terminal(deliveryId)).map(({ event }) => event.outcome), { timeout: 20_000 }).toEqual(['done']);
          await expect.poll(deliveries).toContainEqual(expect.objectContaining({ id: deliveryId, state: 'delivered' }));
          expect(await notices()).toHaveLength(1);
        }
        expect(await row()).toMatchObject({ id, workspaceId: original.workspaceId, agentSessionRef: original.agentSessionRef });
        expect(calls('session/prompt')).toBe(1);
        expect(calls('session/load')).toBe(0);
        expect(calls('session/cancel')).toBe(0);
      } catch (error) {
        console.error(`isolated Hub log (${log}):\n${readHubLog(log)}`);
        throw error;
      } finally {
        try { if (worker) await stop(worker); } finally { await stop(hub); }
      }
    });
  });
}
