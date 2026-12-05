import assert from 'node:assert/strict';
import { realpath } from 'node:fs/promises';
import { asSessionId } from '@agent-hub/domain';
import { createTeamThreadOciBackend } from '../../../apps/worker/src/team-thread-oci.ts';

const [imageId, volumeName, workspaceRoot] = process.argv.slice(2);
if (!imageId || !volumeName || !workspaceRoot) throw new Error('fixture arguments required');
const environment = { teamId: 'fixture', projectId: 'fixture', workspaceId: 'fixture', workerId: 'fixture', agentId: 'fixture', model: 'fixture', imageId, volumeName };
const backend = createTeamThreadOciBackend(JSON.stringify([{ ...environment, workspaceRoot }]), 'fixture');
assert.ok(backend);
const ready = await backend.readyEnvironments();
const resolved = await backend.resolve({ environment, workspaceRoot });
assert.equal(ready.length === 1, resolved !== null);
const canonical = await realpath(workspaceRoot).catch(() => null);
if (canonical !== workspaceRoot) {
  assert.deepEqual(ready, []);
  assert.equal(resolved, null);
  console.log('backend positive: SKIPPED (canonical volume root unavailable); fail-closed verified');
  if (process.env['REQUIRE_TEAM_OCI_READY'] === '1') throw new Error('REQUIRE_TEAM_OCI_READY=1: backend is not ready');
} else {
  assert.ok(resolved, 'canonical root is accessible but backend rejected fixture');
  assert.deepEqual(ready, [{ environment, workspaceRoot }]);
  const started = await resolved.start({ sessionId: asSessionId('fixture-session'), taskId: null, workspaceRoot, resume: null, options: { model: 'fixture' } });
  assert.ok(started.ok, 'fixture backend start failed');
  const session = started.value;
  const events = session.events()[Symbol.asyncIterator]();
  const next = async () => {
    const timer = AbortSignal.timeout(15_000);
    return Promise.race([
      events.next(),
      new Promise<never>((_, reject) => timer.addEventListener('abort', () => reject(new Error('timed out waiting for fixture event')), { once: true }))
    ]);
  };
  try {
    const prompt = await session.prompt({ text: 'fixture prompt', parts: [], deliveryId: 'fixture-delivery' });
    assert.ok(prompt.ok, 'fixture prompt failed');
    let sawText = false;
    for (;;) {
      const event = await next();
      assert.equal(event.done, false, 'event stream ended before terminal event');
      if (event.value.kind === 'text' && event.value.text === 'fixture permission cancelled') sawText = true;
      if (event.value.kind === 'ended') {
        assert.equal(event.value.outcome, 'done');
        assert.equal(event.value.deliveryId, 'fixture-delivery');
        break;
      }
    }
    assert.ok(sawText, 'fixture did not observe cancelled permission');
  } finally {
    await session.dispose();
  }
  for (;;) {
    const event = await next();
    assert.equal(event.done, false, 'event stream closed before dispose terminal event');
    if (event.value.kind === 'ended') {
      assert.equal(event.value.outcome, 'stopped');
      break;
    }
  }
  console.log('backend positive: PASS (raw model attested, permission cancelled, prompt done, dispose stopped)');
}
