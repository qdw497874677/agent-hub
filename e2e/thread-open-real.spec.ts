import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, request, test, type APIResponse } from '@playwright/test';
import { ensureFakeWorker, stopFakeWorker } from './fake-worker.ts';
import { loginByApi } from './login.ts';
import { expectThreadOffer } from './thread-worker-ready.ts';

type Entry = { event: { kind: string; deliveryId?: string; outcome?: string; text?: string } };
type First = { turnId: string; deliveryId: string; state: 'accepted' };
type OpenReceipt = { threadId: string; position: 'topLevel' | 'child'; contextState: string; firstTurn?: First };
type LaunchReceipt = { threadId: string; sessionId: string; turnId: string; deliveryId: string };
type PromptLog = { pid: number; sessionId: string; text: string };

async function body<T>(response: APIResponse, status: number): Promise<T> {
  expect(response.status(), `${response.url()}: ${await response.text()}`).toBe(status);
  return response.json();
}

// Real authenticated Hub, enrolled Worker and ACP process: neither HTTP routes nor
// canonical history/receipts are manufactured by this test.
test('open matrix: durable receipts, placement, independent first turns and frozen history', async ({ page, baseURL }) => {
  test.setTimeout(240_000);
  const root = mkdtempSync(join(tmpdir(), 'thread-open-real-'));
  const methods = join(root, 'methods.jsonl');
  const prompts = join(root, 'prompts.jsonl');
  const rows = <T>(path: string): T[] => existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as T) : [];
  const promptRows = () => rows<PromptLog>(prompts);
  const methodRows = () => rows<{method:string}>(methods);
  try {
    await loginByApi(page);
    const workerId = await ensureFakeWorker(page, baseURL!, 'opencode', { agentArgs: ['--context-window', '16000', '--method-log', methods, '--prompt-log', prompts] });
    await expectThreadOffer(page.request, workerId, 'opencode', 'fake/m2');
    const csrf = (await page.context().cookies()).find(c => c.name === 'hub_csrf')!.value;
    const headers = { origin: baseURL!, 'x-hub-csrf': csrf };
    const post = (url: string, data: object) => page.request.post(url, { headers, data });
    const put = (url: string, data: object) => page.request.put(url, { headers, data });
    const get = <T>(url: string) => page.request.get(url).then(r => body<T>(r, 200));
    const project = await body<{id:string}>(await post('/api/projects', { name: `open-real-${randomUUID()}`, rootPath: root, workerId }), 201);
    const workspace = await body<{id:string}>(await post(`/api/projects/${project.id}/workspaces`, { workerId, kind:'long_lived', mode:'link', path:root }), 201);
    const draftId = `open-source-${randomUUID()}`;
    const sourceText = `SOURCE_BEFORE_${randomUUID()}`;
    const afterText = `SOURCE_AFTER_${randomUUID()}`;
    const draft = { projectId:project.id, workspaceId:workspace.id, workerId, agentId:'opencode', model:'fake/m2', options:{}, text:sourceText, attachmentIds:[] };
    const saved = await body<{draft:{revision:number}}>(await put(`/api/me/thread-drafts/${draftId}`, { baseRevision:0, body:draft }), 200);
    const { receipt:source } = await body<{receipt:LaunchReceipt}>(await post('/api/threads/launch', { ...draft, draftId, revision:saved.draft.revision, commandId:draftId }), 202);
    const waitDone = async (sessionId:string, deliveryId:string) => {
      await expect.poll(async () => (await get<Entry[]>(`/api/sessions/${sessionId}/events`)).filter(e => e.event.kind === 'ended' && e.event.deliveryId === deliveryId).map(e => e.event.outcome), {timeout:60_000}).toEqual(['done']);
    };
    await waitDone(source.sessionId, source.deliveryId);
    const later = await body<{receipt:LaunchReceipt}>(await post(`/api/threads/${source.threadId}/turns`, { messageId:`later-${randomUUID()}`, text:afterText }), 202);
    await waitDone(source.sessionId, later.receipt.deliveryId);

    const expectedChildren:string[] = [];
    const expectedTop:string[] = [source.threadId];
    const firsts:{id:string; sessionId:string; text:string}[] = [];
    for (const position of ['topLevel', 'child'] as const) for (const kind of ['fresh', 'fork'] as const) for (const mode of ['none', 'send'] as const) {
      const key = `open-${position}-${kind}-${mode}-${randomUUID()}`;
      const firstText = `FIRST_${position}_${kind}_${mode}_${randomUUID()}`;
      const input = { requestKey:key, source:{kind:'thread', id:source.threadId}, position,
        context:kind === 'fork' ? {kind, turnId:source.turnId} : {kind},
        firstTurn:mode === 'send' ? {kind:mode, text:firstText} : {kind:mode}, title:key };
      const before = methodRows().length;
      // Discard the POST body, as if its response were lost; recover only via GET.
      const posted = await post('/api/threads/open', input);
      expect(posted.status(), await posted.text()).toBe(202);
      const receiptUrl = `/api/threads/open/receipts/${key}?kind=thread&source=${encodeURIComponent(source.threadId)}`;
      const {receipt} = await get<{receipt:OpenReceipt}>(receiptUrl);
      expect(receipt).toMatchObject({position, contextState:kind === 'fresh' ? 'fresh' : mode === 'send' ? 'portable' : 'pending'});
      expect(receipt.threadId).not.toBe(source.threadId);
      expect((await body<{receipt:OpenReceipt}>(await post('/api/threads/open', input), 202)).receipt).toEqual(receipt);
      expect((await post('/api/threads/open', {...input, title:`${key}-changed`})).status()).toBe(409);
      (position === 'child' ? expectedChildren : expectedTop).push(receipt.threadId);
      if (mode === 'none') {
        expect(receipt.firstTurn).toBeUndefined();
        const {thread} = await get<{thread:{threadId:string;state:string;sessionId?:string}}>(`/api/threads/${receipt.threadId}`);
        expect(thread).toMatchObject({threadId:receipt.threadId,state:'empty'});
        expect(thread.sessionId).toBeUndefined();
        expect(methodRows().length).toBe(before);
      } else {
        expect(receipt.firstTurn).toMatchObject({state:'accepted'});
        const {thread} = await get<{thread:{sessionId:string}}>(`/api/threads/${receipt.threadId}`);
        expect(thread.sessionId).not.toBe(source.sessionId);
        await waitDone(thread.sessionId, receipt.firstTurn!.deliveryId);
        const sent = promptRows().filter(row => row.text.includes(firstText));
        expect(sent).toHaveLength(1);
        expect(sent[0].text.split(firstText)).toHaveLength(2);
        if (kind === 'fork') {
          expect(sent[0].text.split(sourceText)).toHaveLength(2);
          expect(sent[0].text).not.toContain(afterText);
        } else {
          expect(sent[0].text).not.toContain(sourceText);
          expect(sent[0].text).not.toContain(afterText);
        }
        firsts.push({id:receipt.threadId, sessionId:thread.sessionId, text:firstText});
      }
    }
    expect(new Set(firsts.map(item => item.sessionId)).size).toBe(firsts.length);
    const children = await get<{children:{threadId:string}[]}>(`/api/threads/${source.threadId}/children`);
    expect(children.children.map(c => c.threadId).sort()).toEqual(expectedChildren.sort());
    const list = await get<{threads:{threadId:string}[]}>(`/api/projects/${project.id}/threads`);
    expect(list.threads.map(t => t.threadId).sort()).toEqual(expectedTop.sort());

    // A later target turn must not replay the history envelope; source remains independent.
    const target = firsts.find(item => item.text.includes('_fork_'))!;
    const targetNext = `TARGET_NEXT_${randomUUID()}`;
    const follow = await body<{receipt:LaunchReceipt}>(await post(`/api/threads/${target.id}/turns`, {messageId:`follow-${randomUUID()}`,text:targetNext}), 202);
    await waitDone(target.sessionId, follow.receipt.deliveryId);
    const targetPrompts = promptRows().filter(row => row.text.includes(targetNext));
    expect(targetPrompts).toHaveLength(1);
    expect(targetPrompts[0].text).not.toContain(sourceText);
    expect(targetPrompts[0].text).not.toContain(target.text);
    const sourcePrompts = (await get<Entry[]>(`/api/sessions/${source.sessionId}/events`)).filter(e => e.event.kind === 'prompt').map(e => e.event.text);
    expect(sourcePrompts).toEqual([sourceText, afterText]);
    expect((await get<{receipt:null}>(`/api/threads/open/receipts/unknown-${randomUUID()}?kind=thread&source=${source.threadId}`)).receipt).toBeNull();
    const anonymous = await request.newContext({baseURL});
    try {
      const denied = await anonymous.get(`/api/threads/open/receipts/unknown?kind=thread&source=${source.threadId}`);
      expect(denied.ok()).toBe(false);
    } finally { await anonymous.dispose(); }
  } finally {
    stopFakeWorker();
    rmSync(root, { recursive:true, force:true });
  }
});
