import { mkdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from '@playwright/test';
import { ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SHOTS, createBot, headersOf, json, say, tool } from './bots-v2-helpers.ts';

/**
 * P6 后台例行：巡视（只读工具）、整理记忆（无工具、可撤销）、3 个模板（默认暂停）。
 * 不调任何真模型：hub 托管的 cn-glm-flash 供应商指到本测试起的假 OpenAI 接口（假密钥），巡视用假 ACP。
 */
type Routines = { model: string; modelReady: boolean; modelProblem: string | null; routines: { kind: string; on: boolean; runs: { id: string; state: string; summary: string; undoVersion: number | null; undone: boolean }[] }[] };
type Doc = { version: number; body: string; updatedBy: string };
type Auto = { id: string; name: string; enabled: boolean; pausedReason: string | null };
type Entry = { seq: number; event: { kind: string; delta?: string; author?: { name?: string } } };
const result = (reply: string, name: string) => {
  const line = reply.split('tool-result:').find((s) => s.startsWith(`${name}:`)) ?? '';
  return JSON.parse(line.slice(name.length + 1)) as { isError: boolean; text: string };
};

let fakeLlm: Server | null = null;
const llmCalls: { model: string; hasTools: boolean; user: string }[] = [];
test.afterAll(async () => { stopFakeWorker(); await new Promise<void>((r) => (fakeLlm ? fakeLlm.close(() => r()) : r())); });

/** 假 OpenAI chat 接口：把 MEMORY 里重复的行去掉再还回去。 */
async function startFakeLlm(): Promise<string> {
  fakeLlm = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      if (req.url?.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'glm-5.3-flash' }] })); return; }
      const parsed = JSON.parse(body || '{}') as { model?: string; tools?: unknown; messages?: { role: string; content: string }[] };
      const user = parsed.messages?.find((m) => m.role === 'user')?.content ?? '';
      llmCalls.push({ model: parsed.model ?? '', hasTools: parsed.tools !== undefined, user });
      const memory = user.replace(/^MEMORY\.md：\n/, '');
      const seen = new Set<string>();
      const tidied = memory.split('\n').filter((l) => { if (!l.startsWith('- ')) return true; if (seen.has(l)) return false; seen.add(l); return true; }).join('\n');
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '```markdown\n' + tidied.trim() + '\n```' } }] }));
    });
  });
  await new Promise<void>((r) => fakeLlm!.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(fakeLlm!.address() as AddressInfo).port}/v1`;
}

test('后台例行：没有 hub glm-flash 不能开；巡视只读、写工具被拒；整理记忆能撤销；模板默认暂停；界面', async ({ page, baseURL }) => {
  test.setTimeout(240_000);
  mkdirSync(SHOTS, { recursive: true });
  await loginByApi(page);
  // 假 ACP 以 opencode 的身份登记：这样 Worker 报告它认得 hub 模型提供商（例行要强制用 hub 模型）。
  const workerId = await ensureFakeWorker(page, baseURL!, 'opencode', { agentArgs: ['--mcp-http'] });
  const root = mkdtempSync(join(tmpdir(), 'bots-v2-'));
  const projectId = (await json<{ id: string }>(page.request.post('/api/projects', { data: { name: 'Bot v2 例行', rootPath: root, workerId }, headers: await headersOf(page, baseURL!) }), 201)).id;
  try {
    const bot = await createBot(page, baseURL!, projectId, { displayName: '管家', runtime: 'opencode' });
    const h = await headersOf(page, baseURL!);
    const base = `/api/v2/bots/${bot.botId}`;

    // 默认都关；没有 hub 托管的 glm-flash 就开不了（不回落到别的模型）。
    const first = await json<Routines>(page.request.get(`${base}/routines`));
    expect(first.model).toBe('hub-cn-glm-flash/glm-5.3-flash');
    expect(first.modelReady).toBe(false);
    expect(first.routines.map((r) => [r.kind, r.on])).toEqual([['look-around', false], ['tidy', false]]);
    const refused = await page.request.patch(`${base}/routines/look-around`, { data: { on: true }, headers: h });
    expect(refused.status()).toBe(409);
    expect(await refused.text()).toContain('hub-cn-glm-flash');
    // 通用设置接口也开不了（绕不过模型核对）。
    await json(page.request.patch(base, { data: { settings: { lookAround: { on: true, every: 'every-4h' } } }, headers: h }));
    expect((await json<Routines>(page.request.get(`${base}/routines`))).routines[0]!.on).toBe(false);

    // 登记 hub 托管的 cn-glm-flash（假接口、假密钥）。
    const llm = await startFakeLlm();
    await json(page.request.post('/api/providers', { headers: h, data: { slug: 'cn-glm-flash', name: 'E2E 假 glm-flash', protocol: 'openai-chat', baseUrl: llm, models: ['glm-5.3-flash'], routing: 'direct', scope: 'hub', enabled: true, apiKey: 'e2e-fake-key-not-a-secret' } }), 201);
    expect((await json<Routines>(page.request.get(`${base}/routines`))).modelReady).toBe(true);

    // 巡视：重点里让它调一个写工具和一个读工具 —— 写的被拒，读的放行，待办没多出来。
    const focus = `${tool('bot.item.add', { title: '巡视加的' })} ${tool('bot.item.list')}`;
    await json(page.request.patch(`${base}/routines/look-around`, { data: { on: true, focus }, headers: h }));
    await json(page.request.post(`${base}/routines/look-around/run`, { data: {}, headers: h }), 202);
    let laChat = '';
    await expect.poll(async () => {
      const chats = await json<{ id: string; kind: string; title: string | null }[]>(page.request.get(`${base}/chats`));
      laChat = chats.find((c) => c.kind === 'automation' && c.title === '巡视')?.id ?? '';
      if (!laChat) return '';
      const out = await json<{ entries: Entry[] }>(page.request.get(`${base}/chats/${laChat}/events?after=0`));
      return out.entries.filter((e) => e.event.kind === 'text').map((e) => e.event.delta ?? '').join('');
    }, { timeout: 60_000 }).toContain('tool-result:bot.item.list:');
    const laOut = await json<{ entries: Entry[] }>(page.request.get(`${base}/chats/${laChat}/events?after=0`));
    const laText = laOut.entries.filter((e) => e.event.kind === 'text').map((e) => e.event.delta ?? '').join('');
    const add = result(laText, 'bot.item.add');
    expect(add.isError).toBe(true);
    expect(add.text).toContain('巡视只能用只读工具');
    expect(result(laText, 'bot.item.list').isError).toBe(false);
    expect(laOut.entries.find((e) => e.event.kind === 'prompt')?.event.author?.name).toBe('例行 · 巡视');
    expect((await json<unknown[]>(page.request.get(`${base}/items`))).length).toBe(0);
    // 同样的写工具在 Home Chat（主人那一轮）照常能用：拒绝只针对巡视会话。
    const homeAdd = await say(page, baseURL!, bot.botId, tool('bot.item.add', { title: '主人加的' }));
    expect(result(homeAdd.reply, 'bot.item.add').isError).toBe(false);

    // 整理记忆：写成新版本；hub 直接调模型、不给工具；能撤销回原样。
    const before = await json<Doc>(page.request.get(`${base}/docs?path=MEMORY.md`));
    const messy = `${before.body.trimEnd()}\n- 2026-12-01 发版在周四\n- 2026-12-01 发版在周四\n- 2026-12-02 CI 用 node 24\n`;
    const seeded = await json<Doc>(page.request.put(`${base}/docs?path=MEMORY.md`, { data: { body: messy }, headers: { ...h, 'if-match': String(before.version) } }));
    await json(page.request.patch(`${base}/routines/tidy`, { data: { on: true }, headers: h }));
    await json(page.request.post(`${base}/routines/tidy/run`, { data: {}, headers: h }), 202);
    await expect.poll(async () => (await json<Routines>(page.request.get(`${base}/routines`))).routines[1]!.runs[0]?.state, { timeout: 30_000 }).toBe('done');
    expect(llmCalls).toHaveLength(1);
    expect(llmCalls[0]).toMatchObject({ model: 'glm-5.3-flash', hasTools: false });
    expect(llmCalls[0]!.user).toContain('发版在周四');
    const tidied = await json<Doc>(page.request.get(`${base}/docs?path=MEMORY.md`));
    expect(tidied.version).toBe(seeded.version + 1);
    expect(tidied.body.match(/发版在周四/g)).toHaveLength(1);
    expect(tidied.updatedBy).toMatch(/^routine:tidy:/);

    // 界面：例行区 + 模板（建出来是暂停的）；撤销在界面上点。
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.goto(`/#/b/${bot.botId}/automations`);
    await expect(page.getByTestId('bot-routine')).toHaveCount(2);
    await expect(page.locator('[data-testid=bot-routine][data-kind=tidy]')).toHaveAttribute('data-on', '1');
    await page.getByTestId('bot-routine-undo').click();
    await expect(page.locator('[data-testid=bot-routine][data-kind=tidy]').getByText('已撤销')).toBeVisible();
    const undone = await json<Doc>(page.request.get(`${base}/docs?path=MEMORY.md`));
    expect(undone.body).toBe(seeded.body);
    expect((await page.request.post(`${base}/routines/runs/${(await json<Routines>(page.request.get(`${base}/routines`))).routines[1]!.runs[0]!.id}/undo`, { data: {}, headers: h })).status()).toBe(409);

    const templates = await json<{ id: string }[]>(page.request.get('/api/v2/automation-templates'));
    expect(templates.map((t) => t.id)).toEqual(['daily-brief', 'pr-watch', 'weekly-review', 'issue-triage', 'release-notes']);
    await page.locator('[data-testid=bot-automation-template][data-template=daily-brief]').click();
    await expect(page.getByTestId('bot-automation')).toHaveCount(1);
    await expect(page.getByTestId('bot-automation-paused')).toHaveText('模板带的，确认后再启用');
    const autos = await json<Auto[]>(page.request.get(`${base}/automations`));
    expect(autos).toMatchObject([{ name: '每日小结', enabled: false, pausedReason: '模板带的，确认后再启用' }]);
    await page.screenshot({ path: `${SHOTS}/p6-routines-1280.png`, fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await expect(page.getByTestId('bot-routine')).toHaveCount(2);
    await page.screenshot({ path: `${SHOTS}/p6-routines-390.png`, fullPage: true });
    // 巡视对话：只读横幅。
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.goto(`/#/b/${bot.botId}/c/${laChat}`);
    await expect(page.getByTestId('bot-chat-archived')).toContainText('后台例行的对话');
    await page.screenshot({ path: `${SHOTS}/p6-look-around-1280.png`, fullPage: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
