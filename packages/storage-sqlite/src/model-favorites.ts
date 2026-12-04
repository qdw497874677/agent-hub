import type { DatabaseSync } from 'node:sqlite';
import { inTransaction } from './tx.ts';

export const MODEL_FAVORITES_LIMIT = 100;
export const MODEL_FAVORITES_SCHEMA = `
CREATE TABLE IF NOT EXISTS model_favorites (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  UNIQUE(user_id, agent_id, model_id)
);
`;

export interface ModelFavorite {
  readonly agentId: string;
  readonly modelId: string;
}

export interface ModelFavoritesStore {
  list(userId: string): ModelFavorite[];
  set(userId: string, favorite: ModelFavorite, enabled: boolean):
    | { ok: true; favorites: ModelFavorite[] }
    | { ok: false; reason: 'limit' };
}

/** Opaque IDs only; no lookup of currently available models is needed to remove one. */
export function createSqliteModelFavorites(db: DatabaseSync): ModelFavoritesStore {
  db.exec(MODEL_FAVORITES_SCHEMA);
  const list = (userId: string): ModelFavorite[] =>
    (db.prepare('SELECT agent_id AS agentId, model_id AS modelId FROM model_favorites WHERE user_id = ? ORDER BY sequence')
      .all(userId) as unknown as ModelFavorite[]).map(({ agentId, modelId }) => ({ agentId, modelId }));
  return {
    list,
    set(userId, favorite, enabled) {
      return inTransaction(db, () => {
        if (!enabled) {
          db.prepare('DELETE FROM model_favorites WHERE user_id = ? AND agent_id = ? AND model_id = ?')
            .run(userId, favorite.agentId, favorite.modelId);
        } else {
          const exists = db.prepare('SELECT 1 FROM model_favorites WHERE user_id = ? AND agent_id = ? AND model_id = ?')
            .get(userId, favorite.agentId, favorite.modelId);
          if (!exists) {
            const count = db.prepare('SELECT COUNT(*) AS count FROM model_favorites WHERE user_id = ?').get(userId) as { count: number };
            if (count.count >= MODEL_FAVORITES_LIMIT) return { ok: false as const, reason: 'limit' as const };
            db.prepare('INSERT INTO model_favorites (user_id, agent_id, model_id) VALUES (?, ?, ?)')
              .run(userId, favorite.agentId, favorite.modelId);
          }
        }
        return { ok: true as const, favorites: list(userId) };
      });
    }
  };
}
