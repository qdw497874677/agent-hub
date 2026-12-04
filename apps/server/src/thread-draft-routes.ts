import type { Hono } from 'hono';
import { z } from 'zod';
import type { ThreadDraftsStore } from '@agent-hub/storage-sqlite';
import type { PrincipalOf } from './auth.ts';

const id = z.string().min(1).max(512).refine(s => s.trim() === s && !/[\u0000-\u001f\u007f-\u009f]/u.test(s));
const bodySchema = z.object({
  text: z.string().max(65536), projectId: id.nullable(), workerId: id.nullable(), workspaceId: id.nullable(),
  agentId: id.nullable(), model: id.nullable(),
  options: z.record(id, z.string().max(4096)).refine(o => Object.keys(o).length <= 64),
  attachmentIds: z.array(id).max(64)
}).strict();
const inputSchema = z.object({ baseRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1), body: bodySchema }).strict();
const MAX_REQUEST_BYTES = 128 * 1024;

// Count bytes from the stream rather than trusting Content-Length, including chunked requests.
async function readJson(request: Request): Promise<{ value: unknown } | { tooLarge: true }> {
  if (!request.body) return { value: null };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_REQUEST_BYTES) { void reader.cancel().catch(() => {}); return { tooLarge: true }; }
    chunks.push(value);
  }
  try { return { value: JSON.parse(Buffer.concat(chunks).toString('utf8')) }; } catch { return { value: null }; }
}

/** Register after installAuth. Install no-store before installAuth as well for auth failures. */
export function installThreadDraftRoutes(app: Hono, store: ThreadDraftsStore, principalOf: PrincipalOf): void {
  const noStore = async (c: import('hono').Context, next: import('hono').Next) => { c.header('Cache-Control', 'no-store'); await next(); };
  app.use('/api/me/thread-drafts', noStore);
  app.use('/api/me/thread-drafts/*', noStore);
  app.get('/api/me/thread-drafts', c => {
    const p = principalOf(c);
    if (!p || p.via) return c.json({ error: { code: 'unauthorized', message: '请先登录' } }, 401);
    return c.json({ drafts: store.list(p.user.id) });
  });
  app.get('/api/me/thread-drafts/:draftId', c => {
    const p = principalOf(c);
    if (!p || p.via) return c.json({ error: { code: 'unauthorized', message: '请先登录' } }, 401);
    const draftId = id.safeParse(c.req.param('draftId'));
    if (!draftId.success) return c.json({ error: { code: 'invalid', message: '草稿 ID 不合法' } }, 400);
    const draft = store.get(p.user.id, draftId.data);
    if (!draft) return c.json({ error: { code: 'not_found', message: '草稿不存在' } }, 404);
    return c.json({ draft });
  });
  app.put('/api/me/thread-drafts/:draftId', async c => {
    const p = principalOf(c);
    if (!p || p.via) return c.json({ error: { code: 'unauthorized', message: '请先登录' } }, 401);
    const draftId = id.safeParse(c.req.param('draftId'));
    if (!draftId.success) return c.json({ error: { code: 'invalid', message: '草稿 ID 不合法' } }, 400);
    const raw = await readJson(c.req.raw);
    if ('tooLarge' in raw) return c.json({ error: { code: 'limit', message: '请求过大，请保留本地草稿' } }, 413);
    const input = inputSchema.safeParse(raw.value);
    if (!input.success) return c.json({ error: { code: 'invalid', message: '请求体不合法' } }, 400);
    const result = store.put(p.user.id, draftId.data, input.data.baseRevision, input.data.body);
    if (result.kind === 'missing') return c.json({ error: { code: 'not_found', message: '草稿不存在，请保留本地草稿' } }, 404);
    if (result.kind === 'limit') return c.json({ error: { code: 'limit', message: '草稿空间已达上限，请保留本地草稿' } }, 409);
    if (result.kind === 'conflict') return c.json({ draft: result.draft, alternative: result.alternative }, 409);
    return c.json({ draft: result.draft });
  });
}
