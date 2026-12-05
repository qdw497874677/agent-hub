import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTeamMemberships } from './team-memberships.ts';

function setup(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = MEMORY;
    PRAGMA foreign_keys = ON;
    CREATE TABLE users (id TEXT PRIMARY KEY, team_id TEXT, role TEXT NOT NULL, disabled_at INTEGER, deleted_at INTEGER);
    CREATE TABLE teams (id TEXT PRIMARY KEY);
    CREATE TABLE team_roles (id TEXT PRIMARY KEY, team_id TEXT NOT NULL);
    INSERT INTO teams VALUES ('A'), ('B'), ('C');
    INSERT INTO users VALUES ('alice', 'A', 'admin', NULL, NULL),
      ('disabled', 'A', 'member', 1, NULL), ('deleted', 'A', 'member', NULL, 1),
      ('unassigned', NULL, 'owner', NULL, NULL);
    INSERT INTO team_roles VALUES ('a-role', 'A'), ('b-role', 'B');
  `);
}

test('target-team roles stay separate and legacy role changes remain authoritative', () => {
  const db = new DatabaseSync(':memory:');
  try {
    setup(db);
    const s = createTeamMemberships(db);
    assert.deepEqual(s.resolve('alice', 'A'), { accountId: 'alice', teamId: 'A', role: 'admin' });
    assert.equal(s.resolve('alice', 'B'), null);
    assert.deepEqual(s.grant('alice', 'B', 'member', 1), { accountId: 'alice', teamId: 'B', role: 'member' });
    assert.equal(s.grant('alice', 'B', 'admin', 2)?.role, 'member');
    assert.deepEqual(s.listByAccount('alice'), [
      { accountId: 'alice', teamId: 'A', role: 'admin' },
      { accountId: 'alice', teamId: 'B', role: 'member' }
    ]);
    assert.equal((db.prepare("SELECT team_id FROM users WHERE id = 'alice'").get() as { team_id: string }).team_id, 'A');
    assert.equal((s.grant('alice', 'A', 'viewer', 2))?.role, 'admin');
    db.exec("UPDATE users SET role = 'viewer' WHERE id = 'alice'");
    assert.equal((s.resolve('alice', 'A'))?.role, 'viewer');
    assert.equal((s.resolve('alice', 'B'))?.role, 'member');
    assert.equal(s.revoke('alice', 'A', 3), true);
    db.exec("UPDATE users SET role = 'owner' WHERE id = 'alice'");
    assert.equal(s.resolve('alice', 'A'), null);
    assert.equal(s.revoke('alice', 'A', 4), false);
    assert.equal((s.grant('alice', 'A', 'viewer', 5))?.role, 'owner');
    assert.equal(s.revoke('alice', 'B', 6), true);
    assert.equal(s.resolve('alice', 'B'), null);
    assert.equal((s.grant('alice', 'B', 'viewer', 7))?.role, 'viewer');
    db.exec("UPDATE users SET team_id = 'C', role = 'member' WHERE id = 'alice'");
    assert.equal((s.resolve('alice', 'C'))?.role, 'member');
    assert.equal((s.resolve('alice', 'B'))?.role, 'viewer');
    assert.equal((s.resolve('alice', 'A'))?.role, 'viewer');
  } finally { db.close(); }
});

test('unknown, inactive and wrong-team custom roles do not grant; reads never materialize', () => {
  const db = new DatabaseSync(':memory:');
  try {
    setup(db);
    const s = createTeamMemberships(db);
    assert.deepEqual(s.listByAccount('unassigned'), []);
    assert.equal(s.resolve('disabled', 'A'), null);
    assert.equal(s.resolve('deleted', 'A'), null);
    assert.equal(s.grant('disabled', 'B', 'member', 1), null);
    assert.equal(s.grant('deleted', 'B', 'member', 1), null);
    assert.equal(s.grant('missing', 'B', 'member', 1), null);
    assert.equal(s.grant('alice', 'missing', 'member', 1), null);
    assert.equal(s.grant('alice', 'B', 'custom:a-role', 1), null);
    assert.equal(s.grant('alice', 'B', 'custom:missing', 1), null);
    assert.equal(s.revoke('alice', 'C', 1), false);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM team_memberships').get() as { n: number }).n, 0);
    assert.equal((s.grant('alice', 'B', 'custom:b-role', 2))?.role, 'custom:b-role');
    db.exec("DELETE FROM team_roles WHERE id = 'b-role'");
    assert.equal(s.resolve('alice', 'B'), null);
    db.exec("UPDATE users SET disabled_at = 3 WHERE id = 'alice'");
    assert.deepEqual(s.listByAccount('alice'), []);
    // Revocation also works while disabled, so re-enabling cannot restore access.
    assert.equal(s.revoke('alice', 'A', 4), true);
    db.exec("UPDATE users SET disabled_at = NULL WHERE id = 'alice'");
    assert.equal(s.resolve('alice', 'A'), null);
  } finally { db.close(); }
});

test('tombstones persist on reopen and writes participate in an outer transaction', () => {
  const dir = mkdtempSync(join(tmpdir(), 'team-memberships-'));
  const path = join(dir, 'test.sqlite');
  try {
    let db = new DatabaseSync(path);
    setup(db);
    let s = createTeamMemberships(db);
    assert.equal(s.revoke('alice', 'A', 1), true);
    s.grant('alice', 'B', 'member', 2);
    db.exec('BEGIN');
    s.grant('alice', 'C', 'viewer', 3);
    s.revoke('alice', 'B', 4);
    db.exec('ROLLBACK');
    db.close();
    db = new DatabaseSync(path);
    try {
      s = createTeamMemberships(db);
      assert.equal(s.resolve('alice', 'A'), null);
      assert.equal((s.resolve('alice', 'B'))?.role, 'member');
      assert.equal(s.resolve('alice', 'C'), null);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
