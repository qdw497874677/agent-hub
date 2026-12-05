import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createThreadOpenRuntimeProof } from './thread-open-runtime-proof.ts';

test('runtime adapter passes the exact durable dispatch identity and fails closed',()=>{
  const active={binding:{sessionId:'s'},workerId:'w',startAttemptId:'g',dispatchAttemptId:'a',deliveryId:'d'};
  let seen:unknown;
  const proof=createThreadOpenRuntimeProof({isTurnDispatchActive(input){seen=input;return true;}});
  assert.equal(proof(active),true);
  assert.deepEqual(seen,{sessionId:'s',workerId:'w',startAttemptId:'g',dispatchAttemptId:'a',deliveryId:'d'});
  assert.equal(createThreadOpenRuntimeProof({})(active),false);
  assert.equal(createThreadOpenRuntimeProof({isTurnDispatchActive(){throw Error('offline');}})(active),false);
});
