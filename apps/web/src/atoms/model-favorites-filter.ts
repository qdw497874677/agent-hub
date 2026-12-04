export interface ModelFavorite { readonly agentId: string; readonly modelId: string }

export function isFavorite(favorites: readonly ModelFavorite[], agentId: string, modelId: string): boolean {
  return favorites.some((item) => item.agentId === agentId && item.modelId === modelId);
}

/** Only rows supplied by the current authorized scopes may ever appear. */
export function visibleFavorites<T extends { id: string; rows: readonly { id: string }[] }>(scopes: readonly T[], favorites: readonly ModelFavorite[]): { agent: T; row: T['rows'][number] }[] {
  return scopes.flatMap((agent) => agent.rows.filter((row) => isFavorite(favorites, agent.id, row.id)).map((row) => ({ agent, row: row as T['rows'][number] })));
}
