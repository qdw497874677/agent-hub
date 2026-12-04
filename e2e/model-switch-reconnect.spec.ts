import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';
import { readHubLog, reservePort, spawnHub, stop } from '../apps/server/src/test-support/spawn.ts';

// This Hub is independent of the Playwright webServer: only its DB survives the
// process restart. The fake ACP worker is a real external worker process.
for (const restart of ['hub', 'worker', 'worker-cold-picker'] as const) test(`${restart} restart observes original runtime before explicit model switch`, async ({ page }) => {
  test.setTimeout(150_000);
  const root = mkdtempSync(join(tmpdir(), 'ah-reconnect-'));
  const data = join(root, 'data');
  const gate = join(root, 'resume');
  const protocol = join(root, 'protocol.jsonl');
  const prompts = join(root, 'prompts.jsonl');
  const lifecycle = join(root, 'runtime.jsonl');
  const proxy = join(root, 'fake-proxy.mjs');
  const log = join(root, 'hub.log');
  const ref = 'reconnect-native-ref';
  const port = await reservePort();
  const origin = `http://127.0.0.1:${port}`;
  const lines = (name: string) => existsSync(`${gate}.${name}`) ? readFileSync(`${gate}.${name}`, 'utf8').trim().split('\n') : [];
  const calls = () => existsSync(protocol) ? readFileSync(protocol, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as { method: string; sessionId?: string; value?: string }) : [];
  const promptCalls = () => existsSync(prompts) ? readFileSync(prompts, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as { sessionId: string; matches: boolean }) : [];
  const runtimeEvents = () => existsSync(lifecycle) ? readFileSync(lifecycle, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as { event: string; pid: number }) : [];
  // Observe the actual ACP input, not merely events committed to the Hub.
  // Record method/sessionId and model writes only, never prompts or grants.
  writeFileSync(proxy, `import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
appendFileSync(${JSON.stringify(lifecycle)}, JSON.stringify({ event: 'start', pid: process.pid }) + '\\n');
process.on('exit', () => appendFileSync(${JSON.stringify(lifecycle)}, JSON.stringify({ event: 'exit', pid: process.pid }) + '\\n'));
const child = spawn(process.execPath, process.argv.slice(2), { stdio: ['pipe', 'pipe', 'inherit'] });
child.stdout.pipe(process.stdout);
createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method) appendFileSync(${JSON.stringify(protocol)}, JSON.stringify({ method: msg.method, sessionId: msg.params?.sessionId, ...((msg.method === 'session/set_config_option' && msg.params?.configId === 'model') ? { value: msg.params.value } : msg.method === 'session/set_model' ? { value: msg.params?.modelId } : {}) }) + '\\n');
  if (msg.method === 'session/prompt') appendFileSync(${JSON.stringify(prompts)}, JSON.stringify({ sessionId: msg.params.sessionId, matches: msg.params.prompt.some(block => block.text?.includes('please-report-effective-model')) }) + '\\n');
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
    type Event = { event: { kind: string; delta?: string; deliveryId?: string; outcome?: string } };
    const conversation = (items: Event[]) => items.filter(({ event }) => event.kind !== 'commands');
    const snapshot = () => {
      const db = new DatabaseSync(join(data, 'hub.db'), { readOnly: true });
      try {
        db.exec('BEGIN');
        return {
          session: db.prepare('SELECT * FROM sessions WHERE id=?').get(id),
          journal: db.prepare('SELECT * FROM journal WHERE session_id=? ORDER BY seq').all(id),
          resume: db.prepare('SELECT * FROM model_resume WHERE session_id=?').all(id)
        };
      } finally { db.exec('ROLLBACK'); db.close(); }
    };
    await expect.poll(startup, { timeout: 40_000 }).toMatchObject({ state: 'ready' });
    await expect.poll(modelSwitch, { timeout: 40_000 }).toMatchObject({ state: 'available' });
    const before = await get<Row>(session);
    expect(before).toMatchObject({ id, agentSessionRef: ref, workerId, model });
    expect(before.workspaceId).toBeTruthy();
    expect(lines('new')).toEqual([ref]);
    const initialPrompt = await post<{ deliveryId: string }>(`${session}/prompt`, { text: 'please-report-effective-model' });
    await expect.poll(async () => (await get<Event[]>(`${session}/events`)).some(({ event }) => event.kind === 'ended' && event.deliveryId === initialPrompt.deliveryId && event.outcome === 'done'), { timeout: 40_000 }).toBe(true);
    const events = await get<Event[]>(`${session}/events`);
    expect(events.some(({ event }) => event.kind === 'text' && event.delta === `effective-model:${model}`)).toBe(true);
    const callsBeforeRestart = calls();
    const runtimeBeforeRestart = runtimeEvents();
    expect(runtimeBeforeRestart).toHaveLength(1);
    expect(runtimeBeforeRestart[0]).toMatchObject({ event: 'start' });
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
    if (restart === 'hub') {
      expect(worker.exitCode).toBeNull();
      expect(worker.signalCode).toBeNull();
      expect(runtimeEvents()).toEqual(runtimeBeforeRestart);
      expect(() => process.kill(runtimeBeforeRestart[0]!.pid, 0)).not.toThrow();
    }
    const storeBeforeReads = snapshot();
    const callsBeforeReads = calls();
    expect(callsBeforeReads).toEqual(callsBeforeRestart);
    const runtimeBeforeReads = runtimeEvents();
    const after = await get<Row>(session);
    expect(after).toMatchObject({ id, agentSessionRef: ref, workerId, workspaceId: before.workspaceId, model });
    const observedStartup = await startup();
    const observedSwitch = await modelSwitch();
    console.log(`after restart: session=${id} startup=${JSON.stringify(observedStartup)} model-switch=${JSON.stringify(observedSwitch)} new=${JSON.stringify(lines('new'))} loads=${JSON.stringify(lines('loads'))}`);
    expect(observedStartup).toEqual({ state: 'untracked' });
    expect(observedSwitch).toMatchObject({ state: restart === 'hub' ? 'available' : 'verification_required' });
    // Observation window: catch asynchronous work incorrectly triggered by GET.
    for (let i = 0; i < 3; i++) { await startup(); await modelSwitch(); }
    await page.waitForTimeout(1000);
    expect(lines('new')).toEqual([ref]);
    expect(lines('loads')).toEqual([]);
    expect(calls()).toEqual(callsBeforeReads);
    expect(runtimeEvents()).toEqual(runtimeBeforeReads);
    expect(await get<Event[]>(`${session}/events`)).toEqual(events);
    expect(snapshot()).toEqual(storeBeforeReads);
    if (restart === 'hub') expect(() => process.kill(runtimeBeforeRestart[0]!.pid, 0)).not.toThrow();

    const request = (path: string, data: unknown) => page.request.post(`${origin}${path}`, { data, headers });
    if (restart === 'worker-cold-picker') {
      // Use the real UI and backend: browsing a cold session must not resume the
      // original model until the user sends with the selected destination.
      const writes: { path: string; body: unknown }[] = [];
      page.on('request', (req) => {
        const path = new URL(req.url()).pathname;
        if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method()) && path.startsWith('/api/')) writes.push({ path, body: req.postDataJSON() });
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${origin}/#/p/${project.id}/focus/${id}`);
      const trigger = page.getByTestId('session-model-trigger');
      await expect(trigger).toBeVisible();
      await trigger.click();
      const picker = page.getByTestId('session-model-picker');
      await expect(picker).toBeVisible();
      const target = picker.locator('[data-model-id="fake/m2"]');
      await expect(target).toBeVisible();
      const original = picker.locator(`[data-model-id="${model}"]`);
      await expect(original).toBeVisible();
      await expect(original).not.toHaveAttribute('data-current');
      await expect(original).not.toContainText('当前');
      await expect(picker.getByText('验证原会话', { exact: true })).toHaveCount(0);
      await page.screenshot({ path: test.info().outputPath('cold-picker-390.png') });
      await target.click();
      await expect(trigger).toContainText('m2');
      await expect(page.getByTestId('model-switch-resume')).toHaveCount(0);
      await expect(page.getByTestId('model-switch-confirm')).toHaveCount(0);
      await page.screenshot({ path: test.info().outputPath('cold-draft-390.png') });
      await page.waitForTimeout(1000);
      expect(writes).toEqual([]);
      expect(calls()).toEqual(callsBeforeReads);
      expect(runtimeEvents().filter(({ event }) => event === 'start')).toEqual(runtimeBeforeReads.filter(({ event }) => event === 'start'));
      expect(lines('loads')).toEqual([]);
      expect(lines('requested')).toEqual([]);
      expect(await get<Row>(session)).toMatchObject({ id, agentSessionRef: ref, workerId, workspaceId: before.workspaceId, model });

      const response = page.waitForResponse((res) => new URL(res.url()).pathname === `${session}/prompt` && res.request().method() === 'POST', { timeout: 10_000 });
      await page.getByRole('textbox', { name: '发送消息' }).fill('please-report-effective-model');
      await page.getByRole('button', { name: '发送', exact: true }).click();
      const accepted = await response;
      expect(accepted.ok(), await accepted.text()).toBe(true);
      const { deliveryId } = await accepted.json() as { deliveryId: string };
      expect(deliveryId).toBeTruthy();
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatchObject({ path: `${session}/prompt`, body: { text: 'please-report-effective-model', modelSelection: { agentId: 'opencode', model: 'fake/m2' } } });
      await expect.poll(() => lines('requested'), { timeout: 40_000 }).toEqual(['fake/m2']);
      expect(lines('loads').map((line) => JSON.parse(line))).toEqual([{ ref, injected: [], grant: false }]);
      expect(runtimeEvents().filter(({ event }) => event === 'start')).toHaveLength(runtimeBeforeReads.filter(({ event }) => event === 'start').length + 1);
      expect(calls().filter(({ method }) => method === 'session/prompt')).toEqual(callsBeforeReads.filter(({ method }) => method === 'session/prompt'));
      writeFileSync(`${gate}.allow-1`, 'go\n');
      await expect.poll(async () => (await get<Event[]>(`${session}/events`)).some(({ event }) => event.kind === 'ended' && event.deliveryId === deliveryId && event.outcome === 'done'), { timeout: 40_000 }).toBe(true);
      expect(await get<Row>(session)).toMatchObject({ id, agentSessionRef: ref, workerId, workspaceId: before.workspaceId });
      expect(lines('new')).toEqual([ref]);
      expect(lines('requested')).toEqual(['fake/m2']);
      expect(writes).toHaveLength(1);
      expect(calls().filter(({ method }) => method === 'session/set_config_option' || method === 'session/set_model')).toEqual([
        ...callsBeforeReads.filter(({ method }) => method === 'session/set_config_option' || method === 'session/set_model'),
        { method: 'session/set_config_option', sessionId: ref, value: 'fake/m2' }
      ]);
      expect((await get<{ sessions: Row[] }>(`/api/projects/${project.id}/canvas`)).sessions.map((row) => row.id)).toEqual([id]);
      const finalEvents = await get<Event[]>(`${session}/events`);
      expect(finalEvents.slice(0, events.length)).toEqual(events);
      expect(finalEvents.filter(({ event }) => event.kind === 'text').map(({ event }) => event.delta)).toEqual([`effective-model:${model}`, 'effective-model:fake/m2']);
      expect(calls().filter(({ method }) => method === 'session/prompt')).toEqual([{ method: 'session/prompt', sessionId: ref }, { method: 'session/prompt', sessionId: ref }]);
      expect(promptCalls()).toEqual([{ sessionId: ref, matches: true }, { sessionId: ref, matches: true }]);
      return;
    }
    if (restart === 'worker') {
      expect(await post(`${session}/model-switch`, { verify: true, expectedModel: before.model })).toMatchObject({ state: 'restarting' });
      await expect.poll(() => lines('requested'), { timeout: 40_000 }).toEqual([model]);
      expect(lines('loads').map((line) => JSON.parse(line))).toEqual([{ ref, injected: [model], grant: true }]);
      expect(await modelSwitch()).toMatchObject({ state: 'restarting' });
      expect(await get<Row>(session)).toMatchObject({ id, agentSessionRef: ref, workerId, workspaceId: before.workspaceId, model });
      expect((await request(`${session}/prompt`, { text: 'must not enqueue during verification' })).ok()).toBe(false);
      expect((await request(`${session}/options`, { optionId: 'model', value: 'fake/m2', confirm: true })).ok()).toBe(false);
      expect((await request(`${session}/model-switch`, { model: 'fake/m2' })).ok()).toBe(false);
      expect(await get<Event[]>(`${session}/events`)).toEqual(events);
      expect(calls().filter(({ method }) => method === 'session/prompt')).toEqual(callsBeforeReads.filter(({ method }) => method === 'session/prompt'));
      writeFileSync(`${gate}.allow-1`, 'go\n');
      await expect.poll(modelSwitch, { timeout: 40_000 }).toMatchObject({ state: 'available' });
      const afterVerifyEvents = await get<Event[]>(`${session}/events`);
      expect(conversation(afterVerifyEvents)).toEqual(conversation(events));
    }

    expect(await post(`${session}/model-switch`, { model: 'fake/m2' })).toMatchObject({ state: 'restarting' });
    await expect.poll(() => lines('requested'), { timeout: 40_000 }).toEqual(restart === 'worker' ? [model, 'fake/m2'] : ['fake/m2']);
    expect(lines('loads').map((line) => JSON.parse(line))).toEqual(restart === 'worker' ? [
      { ref, injected: [model], grant: true }, { ref, injected: [], grant: false }
    ] : [{ ref, injected: [], grant: false }]);
    writeFileSync(`${gate}.allow-${restart === 'worker' ? 2 : 1}`, 'go\n');
    await expect.poll(modelSwitch, { timeout: 40_000 }).toMatchObject({ state: 'available' });
    expect(await get<Row>(session)).toMatchObject({ id, agentSessionRef: ref, workerId, workspaceId: before.workspaceId, model: 'fake/m2' });
    expect(conversation(await get<Event[]>(`${session}/events`))).toEqual(conversation(events));
    expect(calls().filter(({ method }) => method === 'session/prompt')).toEqual(callsBeforeReads.filter(({ method }) => method === 'session/prompt'));
    expect(calls().filter(({ method }) => method === 'session/set_config_option' || method === 'session/set_model')).toEqual([
      ...callsBeforeReads.filter(({ method }) => method === 'session/set_config_option' || method === 'session/set_model'),
      ...(restart === 'worker' ? [{ method: 'session/set_config_option', sessionId: ref, value: model }] : []),
      { method: 'session/set_config_option', sessionId: ref, value: 'fake/m2' }
    ]);
    expect((await get<{ sessions: Row[] }>(`/api/projects/${project.id}/canvas`)).sessions.map((row) => row.id)).toEqual([id]);
    const { deliveryId } = await post<{ deliveryId: string }>(`${session}/prompt`, { text: 'please-report-effective-model' });
    await expect.poll(async () => (await get<Event[]>(`${session}/events`)).some(({ event }) => event.kind === 'ended' && event.deliveryId === deliveryId && event.outcome === 'done'), { timeout: 40_000 }).toBe(true);
    const finalEvents = await get<Event[]>(`${session}/events`);
    expect(finalEvents.filter(({ event }) => event.kind === 'text').map(({ event }) => event.delta)).toEqual([`effective-model:${model}`, 'effective-model:fake/m2']);
    expect(lines('new')).toEqual([ref]);
    expect(calls().filter(({ method }) => method === 'session/prompt')).toEqual([{ method: 'session/prompt', sessionId: ref }, { method: 'session/prompt', sessionId: ref }]);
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
