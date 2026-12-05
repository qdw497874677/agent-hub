import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteTurnStarts } from './turn-starts.ts';

test('timing proof must match the immutable dispatch fence and cannot change state', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, worker_id TEXT);
      CREATE TABLE message_delivery (id TEXT PRIMARY KEY, session_id TEXT, kind TEXT, state TEXT, created_at INTEGER,
        dispatch_worker_id TEXT, dispatch_start_attempt_id TEXT, dispatch_attempt_id TEXT);
      INSERT INTO sessions VALUES ('s','w');
      INSERT INTO message_delivery VALUES ('d','s','prompt','sending',90,'w','start','dispatch');`);
    const starts = createSqliteTurnStarts(db);
    assert.equal(starts.record('other', 's', 'start', 'dispatch', 'd', 100), false);
    assert.equal(starts.record('w', 's', 'start', 'wrong', 'd', 100), false);
    assert.equal(starts.record('w', 's', 'start', 'dispatch', 'd', 89), false);
    assert.equal(starts.record('w', 's', 'start', 'dispatch', 'd', Date.now() + 60_000), false);
    assert.equal(starts.recordEnd('w', 's', 'start', 'wrong', 'd', 120), false);
    assert.equal(starts.recordEnd('w', 's', 'start', 'dispatch', 'd', 120), true);
    assert.deepEqual(starts.listCompleted('s', ['d']), {});
    assert.equal(starts.record('w', 's', 'start', 'dispatch', 'd', 100), true);
    assert.equal(starts.record('w', 's', 'start', 'dispatch', 'd', 100), true);
    assert.equal(starts.record('w', 's', 'start', 'dispatch', 'd', 101), false);
    assert.deepEqual(starts.list('s', ['d']), { d: 100 });
    assert.deepEqual(starts.listCompleted('s', ['d']), { d: { startedAt: 100, endedAt: 120 } });
    assert.equal(starts.recordEnd('w', 's', 'start', 'dispatch', 'd', 121), false);
    assert.deepEqual(starts.list('s', []), {});
    assert.deepEqual(starts.list('s', Array(51).fill('d')), {});
    assert.equal(db.prepare('SELECT state FROM message_delivery WHERE id=?').get('d')?.['state'], 'sending');
    db.exec("UPDATE message_delivery SET dispatch_attempt_id='new' WHERE id='d'");
    assert.deepEqual(starts.list('s', ['d']), {});
    assert.deepEqual(starts.listCompleted('s', ['d']), {});
  } finally { db.close(); }
});
