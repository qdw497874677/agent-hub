import { useState } from 'react';
import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useAccount } from '../shell/account-context.ts';
import { modelFavoritesApi } from '../shell/api/model-favorites.ts';
import { isFavorite } from './model-favorites-filter.ts';

export function useModelFavorites(enabled: boolean) {
  const account = useAccount();
  const client = useQueryClient();
  const key = ['model-favorites', account?.id] as const;
  const [writeError, setWriteError] = useState<{ accountId: string; message: string } | null>(null);
  const query = useQuery({
    queryKey: key, queryFn: ({ signal }) => modelFavoritesApi.list(signal),
    enabled: enabled && !!account, staleTime: 30_000, retry: false, networkMode: 'always',
  });
  const mutation = useMutation({
    mutationKey: key,
    mutationFn: (input: { accountId: string; agentId: string; modelId: string; favorite: boolean }) => modelFavoritesApi.set(input.agentId, input.modelId, input.favorite),
    onSuccess: async (_data, input) => { setWriteError(null); await client.invalidateQueries({ queryKey: ['model-favorites', input.accountId] }); },
    onError: (_error, input) => { setWriteError({ accountId: input.accountId, message: '收藏未保存，请重试' }); void client.invalidateQueries({ queryKey: ['model-favorites', input.accountId] }); },
  });
  const busy = useIsMutating({ mutationKey: key });
  const error = (writeError && writeError.accountId === account?.id ? writeError.message : null) || (query.isError ? '收藏加载失败，请重试' : null);
  const ready = enabled && !!account && query.isSuccess && !error;
  const favorites = ready ? query.data.favorites : [];
  return {
    favorites, ready, error,
    has: (agentId: string, modelId: string) => isFavorite(favorites, agentId, modelId),
    // Serialize writes for an account so responses cannot race and replace a newer snapshot.
    pending: (_agentId: string, _modelId: string) => busy > 0,
    set: (agentId: string, modelId: string, favorite: boolean) => {
      if (ready && !busy && account) mutation.mutate({ accountId: account.id, agentId, modelId, favorite });
    },
    retry: () => { setWriteError(null); void query.refetch(); },
  };
}

export function FavoriteStar({ label, favorite, disabled, onToggle }: {
  label: string; favorite: boolean; disabled?: boolean; onToggle: () => void;
}) {
  const action = `${favorite ? '取消收藏' : '收藏'} ${label}`;
  return <button type="button" aria-label={action} title={action} aria-pressed={favorite} disabled={disabled}
    onClick={(event) => { event.stopPropagation(); onToggle(); }}
    onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') event.stopPropagation(); }}
    className="grid size-[44px] shrink-0 place-items-center rounded-control text-lg leading-none text-secondary hover:bg-hover aria-pressed:text-warning disabled:opacity-40 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
    <span aria-hidden="true">{favorite ? '★' : '☆'}</span>
  </button>;
}
