import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { readHubLog, reservePort, spawnHub, stop } from '../apps/server/src/test-support/spawn.ts';

// This Hub is independent of the Playwright webServer: only its DB survives the
// process restart. The fake ACP worker is a real external worker process.
for (const restart of ['hub', 'worker'] as const) test(`${restart} restart requires explicit exact-model verification before model switch`, async ({ page }) => {
  test.setTimeout(150_000);
  const root = mkdtempSync(join(tmpdir(), 'ah-reconnect-'));
  const data = join(root, 'data');
  const gate = join(root, 'resume');
  const protocol = join(root, 'protocol.jsonl');
  const proxy = join(root, 'fake-proxy.mjs');
  const log = join(root, 'hub.log');
  const ref = 'reconnect-native-ref';
  const port = await reservePort();
  const origin = `http://127.0.0.1:${port}`;
  const lines = (name: string) => existsSync(`${gate}.${name}`) ? readFileSync(`${gate}.${name}`, 'utf8').trim().split('\n') : [];
  const calls = () => existsSync(protocol) ? readFileSync(protocol, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as { method: string; sessionId?: string }) : [];
  // Observe the actual ACP input, not merely events committed to the Hub.
  // Record method/sessionId only, never prompts, credentials, or provider grants.
  writeFileSync(proxy, `import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const child = spawn(process.execPath, process.argv.slice(2), { stdio: ['pipe', 'pipe', 'inherit'] });
child.stdout.pipe(process.stdout);
createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method) appendFileSync(${JSON.stringify(protocol)}, JSON.stringify({ method: msg.method, sessionId: msg.params?.sessionId }) + '\\n');
  child.stdin.write(line + '\\n');
});
process.stdin.on('end', () => child.stdin.end());
child.on('exit', code => process.exit(code ?? 1));
`);
  const env = {
    PATH: process.env.PATH, HOME: root, TMPDIR: root,
    HUB_HOST: '127.0.0.1', HUB_PORT: String(port), HUB_DATA_DIR: data,
    HUB_SPAWN_WORKER: '0', HUB_TEST_ACCOUNT_FILE: join(root, 'test-account'),
    HUB_MAIL_PROVIDER: 'log', HUB_MAIL_OUTBOX: join(root, 'outbox.jsonl'), HUB_PUBLIC_URL: origin
  };
  const start = () => spawnHub(process.execPath, ['apps/server/src/main.ts'], { env, logFile: log });
  let hub = start();
  let worker: ReturnType<typeof spawnHub> | undefined;
  const waitHub = async () => expect.poll(async () => {
    try { return (await page.request.get(`${origin}/api/health`)).status(); } catch { return 0; }
  }, { timeout: 30_000, message: `Hub did not start; log: ${log}` }).toBe(200);
  try {
    await waitHub();
    const login = await page.request.post(`${origin}/api/auth/login`, { data: { email: 'test@agent-hub.local', password: readFileSync(join(root, 'test-account'), 'utf8').trim() } });
    expect(login.ok(), await login.text()).toBe(true);
    const csrf = (await page.context().cookies(origin)).find((cookie) => cookie.name === 'hub_csrf')?.value ?? '';
    const headers = { origin, 'x-hub-csrf': csrf };
    const post = async <T>(path: string, data: unknown): Promise<T> => {
      const response = await page.request.post(`${origin}${path}`, { data, headers });
      expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
      return await response.json() as T;
    };
    const get = async <T>(path: string): Promise<T> => {
      const response = await page.request.get(`${origin}${path}`);
      expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
      return await response.json() as T;
    };
    const { code } = await post<{ code: string }>('/api/workers/pairing', {});
    const path = `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`;
    const hubUrl = `ws://127.0.0.1:${port}/worker`;
    const enrolled = spawnSync(process.execPath, ['apps/worker/src/enroll.ts'], {
      env: { PATH: path, HOME: root, HUB_URL: hubUrl, HUB_PAIR: code, WORKER_LABEL: 'reconnect-test' }, encoding: 'utf8'
    });
    expect(enrolled.status, enrolled.stderr).toBe(0);
    const [workerId, credential] = enrolled.stdout.trim().split('\n');
    expect(workerId).toBeTruthy();
    expect(credential).toBeTruthy();
    const fake = resolve('packages/adapters/acp/test-fixtures/fake-agent.mjs');
    const startWorker = () => spawnHub(process.execPath, ['apps/worker/src/main.ts'], { logFile: join(root, 'worker.log'), env: {
      PATH: path, HOME: root, TMPDIR: root, HUB_URL: hubUrl, HUB_WORKER_CREDENTIAL: credential,
      WORKER_ID: workerId, WORKER_ORIGIN: 'remote', WORKER_LABEL: 'reconnect-test', WORKER_ROOTS: root,
      WORKER_STATE_DIR: join(root, 'worker'), WORKER_RUNTIMES_DIR: join(root, 'runtimes'), WORKER_MODEL_CHECK: '0',
      ACP_AGENTS: JSON.stringify([{ id: 'opencode', label: '假 ACP', command: process.execPath,
        args: [proxy, fake, '--session-ref', ref, '--model-resume-gate', gate], listModelsArgs: [fake, '--models'] }])
    } });
    worker = startWorker();
    const workerOnline = async () => (await get<Array<{ workerId?: string; id?: string; state: string }>>('/api/workers')).some((item) => (item.workerId ?? item.id) === workerId && item.state === 'online');
    await expect.poll(workerOnline, { timeout: 40_000 }).toBe(true);
    const slug = `reconnect-${port}`;
    const model = `hub-${slug}/model`;
    await post('/api/providers', { slug, name: slug, scope: 'hub', protocol: 'openai-chat', baseUrl: 'http://127.0.0.1:1/v1', models: [{ id: 'model' }], routing: 'hub', apiKey: 'fixture-key' });
    const project = await post<{ id: string }>('/api/projects', { name: slug, rootPath: root, workerId });
    const task = await post<{ id: string }>('/api/tasks', { projectId: project.id, title: slug });
    const { id } = await post<{ id: string }>('/api/sessions/derive', { taskId: task.id, agentId: 'opencode', model });
    const session = `/api/sessions/${id}`;
    const startup = () => get<{ state: string }>(`${session}/startup`);
    const modelSwitch = () => get<{ state: string }>(`${session}/model-switch`);
    type Row = { id: string; agentSessionRef: string; workerId: string; workspaceId: string; model: string };
    await expect.poll(startup, { timeout: 40_000 }).toMatchObject({ state: 'ready' });
    await expect.poll(modelSwitch, { timeout: 40_000 }).toMatchObject({ state: 'available' });
    const before = await get<Row>(session);
    expect(before).toMatchObject({ id, agentSessionRef: ref, workerId, model });
    expect(lines('new')).toEqual([ref]);
    const events = await get<unknown[]>(`${session}/events`);
    const callsBeforeRestart = calls().filter(({ method }) => ['session/new', 'session/load', 'session/prompt'].includes(method));
    console.log(`before ${restart} restart: session=${id} worker=${workerId} ref=${ref} startup=ready model-switch=available log=${log}`);

    if (restart === 'hub') {
      await stop(hub);
      hub = start();
      await waitHub();
    } else {
      await stop(worker);
      await expect.poll(workerOnline, { timeout: 40_000 }).toBe(false);
      worker = startWorker();
    }
    await expect.poll(workerOnline, { timeout: 40_000 }).toBe(true);
    const after = await get<Row>(session);
    expect(after).toMatchObject({ id, agentSessionRef: ref, workerId, workspaceId: before.workspaceId, model });
    const observedStartup = await startup();
    const observedSwitch = await modelSwitch();
    console.log(`after restart: session=${id} startup=${JSON.stringify(observedStartup)} model-switch=${JSON.stringify(observedSwitch)} new=${JSON.stringify(lines('new'))} loads=${JSON.stringify(lines('loads'))}`);
    expect(observedStartup).toEqual({ state: 'untracked' });
    expect(observedSwitch).toMatchObject({ state: 'verification_required' });
    // Observation window: catch asynchronous work incorrectly triggered by GET.
    for (let i = 0; i < 3; i++) { await startup(); await modelSwitch(); }
    await page.waitForTimeout(1000);
    expect(lines('new')).toEqual([ref]);
    expect(lines('loads')).toEqual([]);
    expect(calls().filter(({ method }) => ['session/new', 'session/load', 'session/prompt'].includes(method))).toEqual(callsBeforeRestart);
    expect(await get<unknown[]>(`${session}/events`)).toEqual(events);

    const request = (path: string, data: unknown) => page.request.post(`${origin}${path}`, { data, headers });
    expect(await post(`${session}/model-switch`, { verify: true, expectedModel: before.model })).toMatchObject({ state: 'restarting' });
    await expect.poll(() => lines('requested'), { timeout: 40_000 }).toEqual([model]);
    expect(lines('loads').map((line) => JSON.parse(line))).toEqual([{ ref, injected: [model], grant: true }]);
    expect(await modelSwitch()).toMatchObject({ state: 'restarting' });
    expect(await get<Row>(session)).toMatchObject({ id, agentSessionRef: ref, workerId, workspaceId: before.workspaceId, model });
    expect((await request(`${session}/prompt`, { text: 'must not enqueue during verification' })).ok()).toBe(false);
    expect((await request(`${session}/options`, { optionId: 'model', value: 'fake/m2', confirm: true })).ok()).toBe(false);
    expect((await request(`${session}/model-switch`, { model: 'fake/m2' })).ok()).toBe(false);
    expect(await get<unknown[]>(`${session}/events`)).toEqual(events);
    expect(calls().filter(({ method }) => method === 'session/prompt')).toEqual([]);
    writeFileSync(`${gate}.allow-1`, 'go\n');
    await expect.poll(modelSwitch, { timeout: 40_000 }).toMatchObject({ state: 'available' });
    const afterVerifyEvents = await get<Array<{ event: { kind: string; delta?: string; deliveryId?: string; outcome?: string } }>>(`${session}/events`);
    const conversation = (items: typeof afterVerifyEvents) => items.filter(({ event }) => event.kind !== 'commands');
    expect(conversation(afterVerifyEvents)).toEqual(conversation(events as typeof afterVerifyEvents));

    expect(await post(`${session}/model-switch`, { model: 'fake/m2' })).toMatchObject({ state: 'restarting' });
    await expect.poll(() => lines('requested'), { timeout: 40_000 }).toEqual([model, 'fake/m2']);
    expect(lines('loads').map((line) => JSON.parse(line))).toEqual([
      { ref, injected: [model], grant: true }, { ref, injected: [], grant: false }
    ]);
    writeFileSync(`${gate}.allow-2`, 'go\n');
    await expect.poll(modelSwitch, { timeout: 40_000 }).toMatchObject({ state: 'available' });
    expect(await get<Row>(session)).toMatchObject({ id, agentSessionRef: ref, workerId, workspaceId: before.workspaceId, model: 'fake/m2' });
    expect(conversation(await get<typeof afterVerifyEvents>(`${session}/events`))).toEqual(conversation(events as typeof afterVerifyEvents));
    expect(calls().filter(({ method }) => method === 'session/prompt')).toEqual([]);
    expect((await get<{ sessions: Row[] }>(`/api/projects/${project.id}/canvas`)).sessions.map((row) => row.id)).toEqual([id]);
    const { deliveryId } = await post<{ deliveryId: string }>(`${session}/prompt`, { text: 'please-report-effective-model' });
    await expect.poll(async () => (await get<typeof afterVerifyEvents>(`${session}/events`)).some(({ event }) => event.kind === 'ended' && event.deliveryId === deliveryId && event.outcome === 'done'), { timeout: 40_000 }).toBe(true);
    const finalEvents = await get<typeof afterVerifyEvents>(`${session}/events`);
    expect(finalEvents.filter(({ event }) => event.kind === 'text').map(({ event }) => event.delta)).toEqual(['effective-model:fake/m2']);
    expect(lines('new')).toEqual([ref]);
    expect(calls().filter(({ method }) => method === 'session/prompt')).toEqual([{ method: 'session/prompt', sessionId: ref }]);
  } catch (error) {
    console.error(`isolated Hub log (${log}):\n${readHubLog(log)}`);
    throw error;
  } finally {
    if (worker) await stop(worker);
    await stop(hub);
    // Keep this test's isolated DB and log as reproduction evidence.
    console.log(`reproduction artifacts: ${root}`);
  }
});
