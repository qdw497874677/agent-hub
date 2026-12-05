import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ok, type SessionId, type Subject, type ToolContext } from '@agent-hub/domain';
import { createProjectScriptSubjectOf } from './project-script-identity.ts';

const human = { user: { id: 'human' }, loginId: 'login' } as Subject;
const context = (actor?: {userId:string|null;via:'web'|'bot'|'group'|'connector'|'dispatch'|'tool'}) => ({grant:{sessionId:'s',...(actor ? {actor} : {})}}) as ToolContext;

test('script execution requires an explicit matching web actor and the shared provenance gate', async () => {
  let invoked = 0;
  const resolve = createProjectScriptSubjectOf(async () => { invoked++; return ok(human); });
  assert.equal((await resolve('s' as SessionId, context({userId:'human',via:'web'}))).ok, true);
  for (const actor of [undefined, {userId:null,via:'web'}, {userId:'other',via:'web'}, ...(['bot','group','connector','dispatch','tool'] as const).map(via=>({userId:'human',via}))] as const) {
    assert.equal((await resolve('s' as SessionId, context(actor))).ok, false, JSON.stringify(actor));
  }
  assert.equal(invoked, 2, 'missing or non-human actor must not consult a creator fallback');
});

test('script execution propagates shared provenance gate denial', async () => {
  const { err, forbidden } = await import('@agent-hub/domain');
  const resolve = createProjectScriptSubjectOf(async () => err(forbidden('shared')));
  const result = await resolve('s' as SessionId, context({userId:'human',via:'web'}));
  assert.equal(result.ok, false);
});
