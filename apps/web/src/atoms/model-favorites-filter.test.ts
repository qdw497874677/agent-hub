import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { isFavorite, visibleFavorites } from './model-favorites-filter.ts';

test('favorites match exact agent and model, never stale or inaccessible rows', () => {
  const favorites = [{ agentId: 'a', modelId: 'm' }, { agentId: 'hidden', modelId: 'secret' }, { agentId: 'b', modelId: 'missing' }];
  const scopes = [{ id: 'a', rows: [{ id: 'm', unavailable: 'offline' }, { id: 'other' }] }, { id: 'b', rows: [{ id: 'm' }] }];
  assert.equal(isFavorite(favorites, 'b', 'm'), false);
  assert.deepEqual(visibleFavorites(scopes, favorites).map(({ agent, row }) => [agent.id, row.id]), [['a', 'm']]);
  assert.deepEqual(visibleFavorites([{ id: 'a', rows: [] }], favorites), []);
});
