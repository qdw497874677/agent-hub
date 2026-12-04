import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promptBody } from './prompt-body.ts';

test('prompt carries model intent only when supplied and keeps the message identity', () => {
  assert.deepEqual(promptBody('A', [], 'key-A', { agentId: 'opencode', model: 'provider/A' }),
    { text: 'A', attachments: [], clientMessageId: 'key-A', modelSelection: { agentId: 'opencode', model: 'provider/A' } });
  assert.deepEqual(promptBody('plain', [], 'key-B'), { text: 'plain', attachments: [], clientMessageId: 'key-B' });
});
