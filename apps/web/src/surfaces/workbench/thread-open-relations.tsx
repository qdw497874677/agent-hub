import { useQuery } from '@tanstack/react-query';
import { formatRoute } from '../../shell/route.ts';
import { threadRequest } from './thread-draft-storage.ts';

type Child = { threadId: string; title: string; state: 'empty' | 'active' };

/** Only the separately authorized Hub Thread children endpoint supplies these links. */
export function ThreadOpenRelations({ accountId, threadId }: { accountId: string; threadId: string }) {
  const children = useQuery({
    queryKey: ['thread-open-children', accountId, threadId],
    queryFn: async ({ signal }) => {
      const result = await threadRequest<{ children?: unknown }>(`/api/threads/${encodeURIComponent(threadId)}/children`, {
        signal, headers: { 'X-Hub-Expected-Account': accountId }
      });
      if (result.status !== 200 || !Array.isArray(result.data?.children)) throw new Error('children unavailable');
      const rows: Child[] = [];
      for (const item of result.data.children) {
        if (!item || typeof item !== 'object') throw new Error('invalid children');
        const child = item as Record<string, unknown>;
        if (typeof child.threadId !== 'string' || !/^[\w.:-]{1,128}$/.test(child.threadId)
          || typeof child.title !== 'string' || (child.state !== 'empty' && child.state !== 'active')) throw new Error('invalid children');
        rows.push({ threadId: child.threadId, title: child.title, state: child.state });
      }
      return rows;
    },
    gcTime: 0, staleTime: 0, retry: false, refetchInterval: 15_000, refetchOnWindowFocus: 'always'
  });
  // A failed authorization/refetch must not leave previously authorized names on screen.
  if (children.isError || !children.data?.length) return null;
  return <section aria-label="子对话" className="space-y-1 border-b border-hair py-3">
    <h3 className="text-sub font-semibold text-primary">子对话</h3>
    <ul>{children.data.map(child => <li key={child.threadId}>
      <a href={formatRoute({ page: 'thread', threadId: child.threadId })} className="inline-flex min-h-11 items-center break-words text-left text-sub text-link hover:underline focus-visible:outline-ring">{child.title || '新对话'}</a>
    </li>)}</ul>
  </section>;
}
