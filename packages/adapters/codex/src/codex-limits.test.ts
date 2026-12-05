import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { asSessionId } from '@agent-hub/domain';
import { createCodexRuntime } from './codex-runtime.ts';

const fake = join(dirname(fileURLToPath(import.meta.url)), '..', 'test-fixtures', 'fake-app-server.mjs');
test('Codex live limits read only exposes validated percent windows, never provider metadata', async () => {
  const runtime = createCodexRuntime({command:process.execPath,args:[fake],env:{FAKE_LIMITS:'valid'}});
  const started = await runtime.start({sessionId:asSessionId('limits-test'),taskId:null,workspaceRoot:'/tmp/opencode',resume:null,options:{}});
  assert.ok(started.ok);
  const session = started.value as typeof started.value & { readProviderLimits(): Promise<unknown> };
  try {
    assert.deepEqual(await session.readProviderLimits(), [
      {label:'Codex primary (300 min)',remaining:75,total:100,resetsAt:2000000000000},
      {label:'Codex secondary (10080 min)',remaining:40,total:100}
    ]);
  } finally { await session.dispose(); }
  assert.equal(await session.readProviderLimits(), null);
});

test('Codex declines malformed and unsupported rate limits', async () => {
  for (const value of ['invalid','stale','unsupported']) {
    const runtime = createCodexRuntime({command:process.execPath,args:[fake],env:{FAKE_LIMITS:value}});
    const started = await runtime.start({sessionId:asSessionId('limits-test'),taskId:null,workspaceRoot:'/tmp/opencode',resume:null,options:{}});
    assert.ok(started.ok);
    const session = started.value as typeof started.value & { readProviderLimits(): Promise<unknown> };
    try { assert.equal(await session.readProviderLimits(), null); } finally { await session.dispose(); }
  }
});
