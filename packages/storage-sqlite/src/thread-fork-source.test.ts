import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createThreadForkSource } from './thread-fork-source.ts';

test('freezes the attributed terminal event, not the next prompt', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE journal(session_id TEXT, seq INTEGER, type TEXT, payload TEXT, turn INTEGER, PRIMARY KEY(session_id,seq));
    CREATE TABLE message_delivery(id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER, kind TEXT, state TEXT, attempt INTEGER);
    INSERT INTO journal VALUES('s',1,'prompt','{"kind":"prompt"}',1),('s',2,'ended','{"kind":"ended","deliveryId":"d","outcome":"done"}',1),('s',3,'prompt','{"kind":"prompt"}',2);
    INSERT INTO message_delivery VALUES('d','s',1,'prompt','delivered',1),('d2','s',3,'prompt','queued',0);`);
  const source = createThreadForkSource(db);
  assert.deepEqual(source.latest('s'), {sessionId:'s',turn:1,promptSeq:1,endedSeq:2,deliveryId:'d',outcome:'done'});
  db.prepare("UPDATE message_delivery SET state='undelivered',attempt=1 WHERE id='d2'").run();
  assert.equal(source.latest('s'), null);
  db.close();
});
