import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteThreadDrafts, THREAD_DRAFT_LIMIT, THREAD_DRAFT_ALTERNATIVES_LIMIT } from './thread-drafts.ts';

const body = (text: string) => ({ text, projectId: null, workerId: null, workspaceId: null, agentId: null, model: null, options: {}, attachmentIds: [] });

test('private CAS keeps conflicting revisions idempotently and reads never create', () => {
  const db = new DatabaseSync(':memory:');
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE users(id TEXT PRIMARY KEY); INSERT INTO users VALUES ('a'),('b')");
  const s = createSqliteThreadDrafts(db);
  assert.equal(s.get('a', 'id'), null);
  assert.deepEqual(s.list('a'), []);
  const first = s.put('a', 'id', 0, body('one'));
  assert.equal(first.kind, 'saved');
  const second = s.put('a', 'id', 1, body('remote'));
  assert.equal(second.kind, 'saved');
  const conflict = s.put('a', 'id', 1, body('local'));
  assert.equal(conflict.kind, 'conflict');
  if (conflict.kind !== 'conflict') throw new Error('expected conflict');
  assert.equal(conflict.draft.body.text, 'remote');
  assert.equal(conflict.alternative.body.text, 'local');
  assert.deepEqual(s.put('a', 'id', 1, body('local')), conflict);
  assert.equal(s.get('a', 'id')!.alternatives.length, 1);
  assert.equal(s.get('b', 'id'), null);
  s.put('b', 'id', 0, body('private'));
  assert.equal(s.get('a', 'id')!.body.text, 'remote');
  s.put('a', 'empty', 0, body(''));
  assert.deepEqual(s.list('a').map(x => x.draftId), ['id']);
  s.put('a', 'empty', 1, body(' '));
  assert.deepEqual(s.list('a').map(x => x.draftId), ['empty', 'id']);
  for (let i = 1; i < THREAD_DRAFT_ALTERNATIVES_LIMIT; i++) assert.equal(s.put('a', 'id', 1, body(`alt${i}`)).kind, 'conflict');
  assert.equal(s.put('a', 'id', 1, body('overflow')).kind, 'limit');
  assert.equal(s.put('a', 'id', 1, body('local')).kind, 'conflict');
  for (let i = 2; i < THREAD_DRAFT_LIMIT; i++) assert.equal(s.put('a', `d${i}`, 0, body('x')).kind, 'saved');
  assert.equal(s.put('a', 'overflow', 0, body('x')).kind, 'limit');
  db.close();
});

test('acceptance hides only the accepted canonical revision, not alternatives or later edits', () => {
  const db = new DatabaseSync(':memory:');
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE users(id TEXT PRIMARY KEY); INSERT INTO users VALUES ('a')");
  const s = createSqliteThreadDrafts(db);
  s.put('a', 'id', 0, body('accepted'));
  db.exec("UPDATE human_thread_draft SET accepted_revision = 1 WHERE account_id = 'a' AND draft_id = 'id'");
  assert.deepEqual(s.list('a'), []);
  assert.equal(s.get('a', 'id')!.acceptedRevision, 1);
  assert.equal(s.put('a', 'id', 0, body('offline')).kind, 'conflict');
  assert.equal(s.list('a')[0]!.alternatives[0]!.body.text, 'offline');
  s.put('a', 'id', 1, body('new edit'));
  assert.equal(s.list('a')[0]!.body.text, 'new edit');
  assert.equal(s.list('a')[0]!.alternatives.length, 1);
  db.close();
});

test('quota ignores clean accepted history but blocks reactivating it at capacity', () => {
  const db = new DatabaseSync(':memory:');
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE users(id TEXT PRIMARY KEY); INSERT INTO users VALUES ('a'),('b')");
  const s = createSqliteThreadDrafts(db);
  for (let i=0;i<THREAD_DRAFT_LIMIT+10;i++) {
    const id=`old${i}`; assert.equal(s.put('a',id,0,body('sent')).kind,'saved');
    db.prepare('UPDATE human_thread_draft SET accepted_revision=revision WHERE account_id=? AND draft_id=?').run('a',id);
  }
  assert.deepEqual(s.list('a'),[]);
  for (let i=0;i<THREAD_DRAFT_LIMIT;i++) assert.equal(s.put('a',`active${i}`,0,body(i===0?'':'edit')).kind,'saved');
  assert.equal(s.put('a','overflow',0,body('x')).kind,'limit');
  assert.equal(s.put('a','old0',1,body('later edit')).kind,'limit');
  assert.equal(s.put('a','old0',0,body('conflict')).kind,'limit');
  assert.equal(s.get('a','old0')?.revision,1);
  assert.equal(s.get('a','old0')?.acceptedRevision,1);
  assert.equal(s.put('a','active1',1,body('allowed edit')).kind,'saved');
  assert.equal(s.put('b','private',0,body('x')).kind,'saved');
  db.prepare('UPDATE human_thread_draft SET accepted_revision=revision WHERE account_id=? AND draft_id=?').run('a','active2');
  assert.equal(s.put('a','old0',0,body('conflict')).kind,'conflict');
  assert.equal(s.put('a','old1',1,body('later edit')).kind,'limit');
  assert.equal(s.list('a').some(d=>d.draftId==='old0' && d.alternatives.length===1),true);
  db.close();
});
