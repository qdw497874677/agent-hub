import type { OpenThreadReceipt, OpenThreadSource } from '@agent-hub/contract';
import { threadRequest } from '../../surfaces/workbench/thread-draft-storage.ts';
import { formatRoute } from '../route.ts';

/** A second click/reload after a lost write reply must be a receipt read, not a second fork. */
export async function openForkFromComposer(accountId: string, source: OpenThreadSource): Promise<void> {
  const slot = `agent-hub.open-fork.v1:${JSON.stringify([accountId, source.kind, source.id])}`;
  const headers = { 'x-hub-expected-account': accountId };
  let key: string | null;
  try { key = sessionStorage.getItem(slot); }
  catch { throw new Error('浏览器无法保存分叉请求，尚未创建对话。'); }
  type Response = { receipt?: OpenThreadReceipt | null; error?: { message?: string } };
  let response: { status: number; data: Response };
  if (key !== null) {
    const query = new URLSearchParams({ kind: source.kind, source: source.id });
    response = await threadRequest<Response>(`/api/threads/open/receipts/${encodeURIComponent(key)}?${query}`, { headers });
  } else {
    key = crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
    try { sessionStorage.setItem(slot, key); }
    catch { throw new Error('浏览器无法保存分叉请求，尚未创建对话。'); }
    response = await threadRequest<Response>('/api/threads/open', { method: 'POST', headers, body: JSON.stringify({
      requestKey: key, source, position: 'topLevel', context: { kind: 'fork' }, firstTurn: { kind: 'none' }
    }) }).catch(() => { throw new Error('分叉结果待确认。再次选择“分叉”只会核对原请求，不会重复创建。'); });
    if ([400, 401, 403, 404, 422].includes(response.status)) {
      sessionStorage.removeItem(slot);
      throw new Error(response.data.error?.message ?? '无法从此对话分叉。');
    }
    if (response.status === 409) {
      // A rejected POST has completed, unlike a lost response. Only forget its
      // key if a fresh, authorized read confirms that it created no object.
      const query = new URLSearchParams({ kind: source.kind, source: source.id });
      const checked = await threadRequest<Response>(`/api/threads/open/receipts/${encodeURIComponent(key)}?${query}`, { headers });
      if (checked.status === 200 && checked.data.receipt === null) sessionStorage.removeItem(slot);
      throw new Error(response.data.error?.message ?? '当前不能分叉，请核对来源和权限。');
    }
  }
  const receipt = response.data.receipt;
  if (response.status < 200 || response.status >= 300 || !receipt || !/^[\w.:-]{1,128}$/.test(receipt.threadId))
    throw new Error(response.data.error?.message ?? '尚未核对到分叉回执，不会重新发送。');
  sessionStorage.removeItem(slot);
  window.location.hash = formatRoute({ page: 'thread', threadId: receipt.threadId });
}
