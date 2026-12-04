import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteModelResumes, type ModelResumeClaim } from './model-resumes.ts';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, agent_id TEXT, worker_id TEXT, agent_session TEXT, model TEXT, model_pinned INTEGER, options TEXT, option_spec TEXT);
    INSERT INTO sessions VALUES ('s','opencode','w','native-ref','hub/a',0,'{"model":"hub/a"}','[{"id":"model","label":"Model","category":"model","kind":"select","current":"hub/a","choices":[]}]')`);
  const store = createSqliteModelResumes(db);
  const claim: ModelResumeClaim = { sessionId: 's', workerId: 'w', ref: 'native-ref', originalModel: 'hub/a', target: 'native/b', attemptId: 'a1', connectionId: 'c1' };
  const options = [{ id: 'model', label: 'Model', category: 'model', kind: 'select', current: 'native/b', choices: [] }];
  return { db, store, claim, options };
}

test('model resume commits only the keyed exact receipt atomically', () => {
  const { db, store, claim, options } = fixture();
  assert.equal(store.claim(claim), true);
  assert.equal(store.claim(claim), false);
  assert.equal(store.settle(claim, 'other', claim.target, options), false);
  assert.equal(store.settle({ ...claim, connectionId: 'other' }, claim.ref, claim.target, options), false);
  assert.equal(store.settle(claim, claim.ref, 'hub/a', options), false);
  assert.equal(store.byId('s')?.state, 'claimed');
  assert.equal(db.prepare('SELECT model FROM sessions').get()?.['model'], 'hub/a');
  assert.equal(store.settle(claim, claim.ref, claim.target, options), true);
  assert.equal(store.byId('s'), null);
  const row = db.prepare('SELECT * FROM sessions').get()!;
  assert.equal(row['model'], 'native/b');
  assert.equal(row['model_pinned'], 1);
  assert.deepEqual(JSON.parse(row['option_spec'] as string), options);
  assert.equal(JSON.parse(row['options'] as string).model, 'native/b');
  db.close();
});

test('turn-only settlement updates observed model without changing pinned defaults', () => {
  const { db, store, claim, options } = fixture();
  assert.equal(store.claim(claim), true);
  assert.equal(store.settle(claim, claim.ref, claim.target, options, true), true);
  const row = db.prepare('SELECT model, model_pinned, options FROM sessions').get()!;
  assert.equal(row['model'], claim.target);
  assert.equal(row['model_pinned'], 0);
  assert.deepEqual(JSON.parse(row['options'] as string), { model: claim.originalModel });
  db.close();
});

test('ambiguous options use the previous valid snapshot without inventing candidates', () => {
  const { db, store, claim, options } = fixture();
  assert.equal(store.claim(claim), true);
  assert.equal(store.settle(claim, claim.ref, claim.target, [...options, { ...options[0], current: 'other' }]), true);
  const snapshot = JSON.parse(db.prepare('SELECT option_spec FROM sessions').get()!['option_spec'] as string);
  assert.equal(snapshot.length, 1);
  assert.equal(snapshot[0].current, claim.target);
  assert.deepEqual(snapshot[0].choices, []);
  db.close();
});

test('unknown survives reconstruction and explicit restore requires a new key', () => {
  const { db, store, claim } = fixture();
  assert.equal(store.claim(claim), true);
  assert.equal(store.unknown(claim), true);
  const reopened = createSqliteModelResumes(db);
  assert.equal(reopened.byId('s')?.state, 'unknown');
  assert.equal(reopened.restore({ ...claim, attemptId: 'a2' }), false);
  assert.equal(reopened.restore({ ...claim, target: claim.originalModel }), false);
  const restore = { ...claim, target: claim.originalModel, attemptId: 'a2' };
  assert.equal(reopened.restore(restore), true);
  assert.equal(reopened.settle(claim, claim.ref, claim.target), false);
  assert.equal(reopened.settle(restore, claim.ref, restore.target), true);
  db.close();
});

test('reverify at the saved model refreshes only the runtime snapshot', () => {
  const { db, store, claim, options } = fixture();
  const desired = JSON.stringify({ thought_level: 'high' });
  db.prepare('UPDATE sessions SET options=?').run(desired);
  const verify = { ...claim, target: claim.originalModel };
  const observed = [{ ...options[0]!, current: verify.target, label: 'Verified Model' }];
  assert.equal(store.claim(verify), true);
  assert.equal(store.settle(verify, verify.ref, verify.target, observed), true);
  const row = db.prepare('SELECT model, model_pinned, options, option_spec FROM sessions').get()!;
  assert.equal(row['model'], claim.originalModel);
  assert.equal(row['model_pinned'], 0);
  assert.equal(row['options'], desired);
  assert.deepEqual(JSON.parse(row['option_spec'] as string), observed);
  assert.equal(store.byId('s'), null);
  db.close();
});
