import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createProjectScriptRevisions } from './project-script-revisions.ts';

test('project script revisions track legacy writes and reject stale CAS including ABA', () => {
  const db=new DatabaseSync(':memory:');
  try {
    db.exec("CREATE TABLE projects (id TEXT PRIMARY KEY, checks TEXT NOT NULL); INSERT INTO projects VALUES ('existing','[]')");
    const revisions=createProjectScriptRevisions(db);
    assert.equal(revisions.get('existing'),1);
    assert.equal(revisions.compareAndSet('existing',1,['one']),2);
    assert.equal(revisions.compareAndSet('existing',1,['stale']),null);
    db.exec(`UPDATE projects SET checks='[]' WHERE id='existing'`);
    assert.equal(revisions.get('existing'),3);
    assert.equal(revisions.compareAndSet('existing',1,['stale']),null);
    db.exec("INSERT INTO projects VALUES ('new','[]')");
    assert.equal(revisions.get('new'),1);
    assert.equal(revisions.compareAndSet('missing',1,[]),null);
  } finally {db.close();}
});
