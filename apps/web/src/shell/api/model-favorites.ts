import { call } from './http.ts';
import type { ModelFavorite } from '../../atoms/model-favorites-filter.ts';

export interface ModelFavoritesResponse { readonly favorites: readonly ModelFavorite[] }

export const modelFavoritesApi = {
  list: (signal?: AbortSignal) => call<ModelFavoritesResponse>('/api/me/model-favorites', { signal }),
  set: (agentId: string, modelId: string, favorite: boolean) => call<ModelFavoritesResponse>('/api/me/model-favorites', {
    method: 'PUT', body: JSON.stringify({ agentId, modelId, favorite }),
  }),
};
