import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test, type APIResponse } from '@playwright/test';
import { ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { expectThreadOffer } from './thread-worker-ready.ts';

type ToolResult = { isError?: boolean; structuredContent?: { receipt?: { threadId: string; firstTurn?: { deliveryId: string } } } };
async function body<T>(response: APIResponse, status: number): Promise<T> {
  expect(response.status(), `${response.url()}: ${await response.text()}`).toBe(status);
  return response.json();
}

test('real Codex runtime uses authorized relay to open child exactly once and read receipt after disable', async ({ page, baseURL }) => {
  test.setTimeout(180_000);
  const dir = mkdtempSync(join(tmpdir(), 'thread-agent-runtime-'));
  const key = `agent-${randomUUID()}`, sourceText = `source-${randomUUID()}`, task = `child-task-${randomUUID()}`;
  const rows = () => existsSync(join(dir, 'native-prompts.jsonl')) ? readFileSync(join(dir, 'native-prompts.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as { pid: number; threadId: string; text: string }) : [];
  let restore: (() => Promise<void>) | undefined;
  try {
    await loginByApi(page);
    const shim = join(dir, 'codex-fixture');
    writeFileSync(shim, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 'codex-cli fixture'; exit 0; fi\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(resolve('e2e/thread-open-agent-runtime-fixture.mjs'))} "$@"\n`, { mode: 0o700 });
    const workerId = await ensureFakeWorker(page, baseURL!, 'other-acp', { env: { CODEX_COMMAND: shim, OPENAI_API_KEY: 'fixture-only', THREAD_AGENT_FIXTURE_DIR: dir, THREAD_AGENT_KEY: key, THREAD_AGENT_SOURCE: sourceText, THREAD_AGENT_TASK: task } });
    await expectThreadOffer(page.request, workerId, 'codex', 'gpt-5.1-codex');
    const account = await body<{user:{id:string}}>(await page.request.get('/api/auth/state'), 200);
    const csrf = (await page.context().cookies()).find(c => c.name === 'hub_csrf')!.value;
    const headers = { origin: baseURL!, 'x-hub-csrf': csrf, 'x-hub-expected-account': account.user.id };
    const post = (url:string, data:object) => page.request.post(url, { headers, data });
    const put = (url:string, data:object) => page.request.put(url, { headers, data });
    const get = <T>(url:string) => page.request.get(url, { headers }).then(r => body<T>(r, 200));
    const patchPolicy = (personal:'inherit'|'disabled') => page.request.patch('/api/me/thread-tool-policy', { headers, data: { personal } });
    const original = await get<{personal:'inherit'|'disabled';globalEnabled:boolean}>('/api/me/thread-tool-policy');
    expect(original.globalEnabled, 'test requires global switch enabled').toBe(true);
    await body(await patchPolicy('inherit'), 200);
    restore = async () => { await patchPolicy(original.personal); };

    const project = await body<{id:string}>(await post('/api/projects', { name:`agent-runtime-${randomUUID()}`, rootPath:dir, workerId }), 201);
    const workspace = await body<{id:string}>(await post(`/api/projects/${project.id}/workspaces`, { workerId, kind:'long_lived', mode:'link', path:dir }), 201);
    const draftId = `runtime-${randomUUID()}`;
    const draft = { projectId:project.id, workspaceId:workspace.id, workerId, agentId:'codex', model:'gpt-5.1-codex', options:{}, text:sourceText, attachmentIds:[] };
    const saved = await body<{draft:{revision:number}}>(await put(`/api/me/thread-drafts/${draftId}`, { baseRevision:0, body:draft }), 200);
    const {receipt:source} = await body<{receipt:{threadId:string;sessionId:string;deliveryId:string}}>(await post('/api/threads/launch', { ...draft, draftId, revision:saved.draft.revision, commandId:draftId }), 202);
    await expect.poll(async () => (await get<Array<{id:string;runtimeStartedAt?:number}>>(`/api/sessions/${source.sessionId}/deliveries`)).find(row => row.id === source.deliveryId)?.runtimeStartedAt, {timeout:60_000}).toEqual(expect.any(Number));
    writeFileSync(join(dir, 'invoke'), '');
    await expect.poll(() => existsSync(join(dir, 'opened.json')) || existsSync(join(dir, 'error.json')), {timeout:60_000}).toBe(true);
    expect(existsSync(join(dir, 'error.json')) ? readFileSync(join(dir, 'error.json'), 'utf8') : '', 'fixture MCP connection').toBe('');
    const opened = JSON.parse(readFileSync(join(dir, 'opened.json'), 'utf8')) as {names:string[];first:ToolResult;retry:ToolResult};
    expect(opened.names).toContain('thread_open');
    expect(opened.names).toContain('thread_open_receipt');
    expect(opened.first.isError, JSON.stringify(opened.first)).not.toBe(true);
    expect(opened.retry.isError, JSON.stringify(opened.retry)).not.toBe(true);
    const receipt = opened.first.structuredContent?.receipt;
    expect(receipt?.firstTurn?.deliveryId).toBeTruthy();
    expect(opened.retry.structuredContent?.receipt).toEqual(receipt);
    const child = await get<{thread:{sessionId:string}}>(`/api/threads/${receipt!.threadId}`);
    expect(child.thread.sessionId).not.toBe(source.sessionId);
    const children = await get<{children:{threadId:string}[]}>(`/api/threads/${source.threadId}/children`);
    expect(children.children.filter(item => item.threadId === receipt!.threadId)).toHaveLength(1);
    await expect.poll(() => rows().filter(row => row.text.includes(task)).length, {timeout:60_000}).toBe(1);
    expect(rows().filter(row => row.text.includes(task))[0].pid).not.toBe(rows().find(row => row.text === sourceText)?.pid);

    await body(await patchPolicy('disabled'), 200);
    writeFileSync(join(dir, 'read-disabled'), '');
    await expect.poll(() => existsSync(join(dir, 'read.json')) || existsSync(join(dir, 'error.json')), {timeout:60_000}).toBe(true);
    expect(existsSync(join(dir, 'error.json')) ? readFileSync(join(dir, 'error.json'), 'utf8') : '').toBe('');
    const read = JSON.parse(readFileSync(join(dir, 'read.json'), 'utf8')) as {receipt:ToolResult;denied:ToolResult};
    expect(read.receipt.isError, JSON.stringify(read.receipt)).not.toBe(true);
    expect(read.receipt.structuredContent?.receipt).toEqual(receipt);
    expect(read.denied.isError, JSON.stringify(read.denied)).toBe(true);
    const after = await get<{children:{threadId:string}[]}>(`/api/threads/${source.threadId}/children`);
    expect(after.children).toHaveLength(1);
    expect(rows().filter(row => row.text.includes(task))).toHaveLength(1);
  } finally {
    if (restore) await restore();
    stopFakeWorker();
    rmSync(dir, {recursive:true,force:true});
  }
});
