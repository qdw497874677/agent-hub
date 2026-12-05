import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteThreadCollaboration } from './thread-collaboration.ts';
import { createTeamMemberships } from './team-memberships.ts';

function managedSchema(db:DatabaseSync) {
  db.exec(`CREATE TABLE human_thread_managed(thread_id TEXT,account_id TEXT,project_id TEXT,binding_id TEXT,session_id TEXT,turn_id TEXT,delivery_id TEXT,ordinal INTEGER);
    CREATE TABLE human_thread_bindings(id TEXT,thread_id TEXT,account_id TEXT,project_id TEXT,session_id TEXT,root TEXT,workspace_id TEXT,worker_id TEXT);
    CREATE TABLE human_thread_turns(id TEXT,thread_id TEXT,binding_id TEXT,session_id TEXT,delivery_id TEXT);
    CREATE TABLE human_thread_launch_receipts(account_id TEXT,thread_id TEXT,binding_id TEXT,turn_id TEXT,session_id TEXT,delivery_id TEXT);
    CREATE TABLE human_thread_intents(thread_id TEXT,ordinal INTEGER,account_id TEXT,turn_id TEXT,delivery_id TEXT,binding_id TEXT,session_id TEXT,state TEXT);
    CREATE TABLE sessions(id TEXT,origin_project_id TEXT,created_by TEXT,bot_id TEXT,group_id TEXT,task_id TEXT);
    INSERT INTO human_thread_managed SELECT id,account_id,project_id,'b-'||id,'s-'||id,'turn-'||id,'d-'||id,0 FROM human_threads;
    INSERT INTO human_thread_bindings SELECT 'b-'||id,id,account_id,project_id,'s-'||id,'/root','w','worker' FROM human_threads;
    INSERT INTO human_thread_turns SELECT 'turn-'||id,id,'b-'||id,'s-'||id,'d-'||id FROM human_threads;
    INSERT INTO human_thread_launch_receipts SELECT account_id,id,'b-'||id,'turn-'||id,'s-'||id,'d-'||id FROM human_threads;
    INSERT INTO sessions SELECT 's-'||id,project_id,account_id,NULL,NULL,NULL FROM human_threads;`);
}

test('project enrollment is target-team bound and preserves the preexisting project audience', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY, team_id TEXT, role TEXT NOT NULL, disabled_at INTEGER, deleted_at INTEGER);
      CREATE TABLE teams(id TEXT PRIMARY KEY); CREATE TABLE team_roles(id TEXT PRIMARY KEY, team_id TEXT NOT NULL, permissions TEXT NOT NULL);
      CREATE TABLE projects(id TEXT PRIMARY KEY, team_id TEXT, deleted_at INTEGER);
      CREATE TABLE human_threads(id TEXT PRIMARY KEY, account_id TEXT NOT NULL, project_id TEXT NOT NULL);
      INSERT INTO teams VALUES('A'),('B');
      INSERT INTO users VALUES('owner','A','member',NULL,NULL),('adminA','A','admin',NULL,NULL),('adminB','B','admin',NULL,NULL),('other','A','member',NULL,NULL);
      INSERT INTO projects VALUES('p','A',NULL); INSERT INTO human_threads VALUES('t','owner','p');`);
    managedSchema(db);
    const memberships = createTeamMemberships(db);
    const s = createSqliteThreadCollaboration(db, memberships);
    assert.equal(s.access('owner','t'), null);
    assert.equal(s.enroll({actorId:'adminB', threadId:'t', projectId:'p', teamId:'A', now:1, fence:()=>true}).kind, 'denied');
    assert.equal(s.enroll({actorId:'owner', threadId:'t', projectId:'p', teamId:'B', now:1, fence:()=>true}).kind, 'denied');
    assert.equal(s.enroll({actorId:'owner', threadId:'t', projectId:'p', teamId:'A', now:1, fence:()=>true}).kind, 'ok');
    assert.deepEqual(s.access('other','t'), {canRead:false, canSend:false, canManage:false, canTransfer:false, stewardId:'owner', teamId:'A', projectId:'p', audience:'project', archived:false, version:1});
    assert.equal(s.access('adminA','t')?.canManage, true);
    assert.equal(s.access('adminB','t')?.canRead, false);
  } finally { db.close(); }
});

test('publication source enumeration rejects corrupt history and bounded overflow',()=>{
  const db=new DatabaseSync(':memory:');try {
    db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,team_id TEXT,role TEXT,disabled_at INTEGER,deleted_at INTEGER);
      CREATE TABLE teams(id TEXT PRIMARY KEY);CREATE TABLE team_roles(id TEXT PRIMARY KEY,team_id TEXT,permissions TEXT);
      CREATE TABLE projects(id TEXT PRIMARY KEY,team_id TEXT,deleted_at INTEGER);CREATE TABLE human_threads(id TEXT PRIMARY KEY,account_id TEXT,project_id TEXT);
      INSERT INTO users VALUES('owner','A','admin',NULL,NULL);INSERT INTO teams VALUES('A');INSERT INTO projects VALUES('p','A',NULL);INSERT INTO human_threads VALUES('t','owner','p');`);
    managedSchema(db);const s=createSqliteThreadCollaboration(db,createTeamMemberships(db));
    assert.deepEqual(s.sourceSessions('t'),['s-t']);
    db.exec(`INSERT INTO sessions VALUES('s2','p','owner',NULL,NULL,NULL);INSERT INTO human_thread_bindings VALUES('b2','t','owner','p','s2','/root','w','worker');`);
    assert.equal(s.sourceSessions('t'),null);
    db.exec(`INSERT INTO human_thread_turns VALUES('turn2','t','b2','s2','d2');INSERT INTO human_thread_intents VALUES('t',1,'owner','turn2','d2','b2','s2','completed');`);
    assert.deepEqual(s.sourceSessions('t'),['s-t','s2']);
    db.exec(`UPDATE human_thread_turns SET delivery_id='wrong' WHERE id='turn2'`);assert.equal(s.sourceSessions('t'),null);
    db.exec(`UPDATE human_thread_turns SET delivery_id='d2' WHERE id='turn2';
      WITH RECURSIVE n(x) AS (VALUES(2) UNION ALL SELECT x+1 FROM n WHERE x<1001)
      INSERT INTO human_thread_intents SELECT 't',x,'owner','q'||x,'d'||x,NULL,NULL,'queued' FROM n;`);
    assert.equal(s.sourceSessions('t'),null);
  }finally{db.close();}
});

test('acceptance, approval, revoked membership, stale fences and atomic enrollment', () => {
  const db=new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,email TEXT,team_id TEXT,role TEXT,disabled_at INTEGER,deleted_at INTEGER);
      CREATE TABLE teams(id TEXT PRIMARY KEY); CREATE TABLE team_roles(id TEXT PRIMARY KEY,team_id TEXT,permissions TEXT);
      CREATE TABLE projects(id TEXT PRIMARY KEY,team_id TEXT,deleted_at INTEGER);
      CREATE TABLE human_threads(id TEXT PRIMARY KEY,account_id TEXT,project_id TEXT);
      INSERT INTO teams VALUES('A'),('B');
      INSERT INTO users VALUES('owner','owner@x','A','member',NULL,NULL),('admin','admin@x','A','admin',NULL,NULL),('guest','guest@x','B','admin',NULL,NULL);
      INSERT INTO projects VALUES('p','A',NULL); INSERT INTO human_threads VALUES('t','owner','p'),('u','owner','p');`);
    managedSchema(db);
    const m=createTeamMemberships(db),s=createSqliteThreadCollaboration(db,m),fence=()=>true;
    const input={actorId:'owner',threadId:'t',projectId:'p',teamId:'A',version:null,scope:'write' as const,expiresAt:100,now:10,fence};
    assert.equal(s.invite({...input,accountId:'missing'}).kind,'invalid');
    assert.equal(s.access('owner','t'),null);
    const invitation=s.invite({...input,email:'guest@x'});
    assert.equal(invitation.kind,'ok');if(invitation.kind!=='ok'||invitation.status!=='pending'||typeof invitation.id!=='string')throw Error('no pending invite');
    const id=invitation.id;
    assert.equal(m.resolve('guest','A'),null);
    assert.equal(s.respond({actorId:'guest',inviteId:id,action:'accept',now:11,fence:()=>false}).kind,'changed');
    assert.equal(s.respond({actorId:'guest',inviteId:id,action:'accept',now:11,fence}).kind,'ok');
    assert.deepEqual(s.decision('guest',id,'invites',11),{id,teamId:'A',decision:'accepted'});
    assert.equal(s.decision('admin',id,'invites',11),null);
    assert.deepEqual(s.decision('admin',id,'approvals',11),{id,teamId:'A',decision:'pending'});
    assert.equal(m.resolve('guest','A'),null);
    assert.equal(s.respond({actorId:'guest',inviteId:id,action:'approve',now:12,fence}).kind,'denied');
    assert.equal(s.respond({actorId:'admin',inviteId:id,action:'approve',now:12,fence}).kind,'ok');
    assert.deepEqual(s.decision('admin',id,'approvals',12),{id,teamId:'A',decision:'approved'});
    assert.equal(s.decision('guest',id,'approvals',12),null);
    assert.equal(m.resolve('guest','A')?.role,'member');
    assert.equal(m.resolve('guest','B')?.role,'admin');
    assert.equal(s.access('guest','t')?.canSend,true);
    assert.deepEqual(s.shared('guest'),[{threadId:'t',teamId:'A',scope:'write'}]);
    assert.equal(s.respond({actorId:'guest',inviteId:id,action:'accept',now:13,fence}).kind,'denied');
    const version=s.access('owner','t')!.version;
    assert.equal(s.manage({actorId:'owner',threadId:'t',version:version-1,action:'revoke',accountId:'guest',now:14,fence}).kind,'changed');
    assert.equal(s.manage({actorId:'owner',threadId:'t',version,action:'revoke',accountId:'guest',now:14,fence}).kind,'ok');
    assert.equal(s.access('guest','t')?.canRead,false);
    assert.equal(s.enroll({actorId:'owner',threadId:'u',projectId:'p',teamId:'A',now:15,fence}).kind,'ok');
    const again=s.invite({...input,threadId:'u',version:1,accountId:'guest',now:16});
    assert.equal(again.kind,'ok');
    assert.equal(s.leave({actorId:'guest',threadId:'u',version:1,now:16,fence}).kind,'changed');
    assert.equal(s.leave({actorId:'guest',threadId:'u',version:s.access('guest','u')!.version,now:16,fence}).kind,'ok');
    assert.equal(s.access('guest','u')?.canRead,false);
    assert.equal(s.invite({...input,threadId:'u',version:s.access('owner','u')!.version,accountId:'guest',now:16}).kind,'ok');
    assert.equal(m.revoke('guest','A',17),true);
    assert.equal(s.access('guest','u')?.canRead,false);
    assert.ok(m.grant('guest','A','member',18));
    assert.equal(s.access('guest','u')?.canRead,false);
    assert.deepEqual(s.shared('guest'),[]);
  } finally {db.close();}
});

test('only canonical managed human threads enroll; approver drift and disable fail closed',()=>{
  const db=new DatabaseSync(':memory:');try {
    db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,email TEXT,team_id TEXT,role TEXT,disabled_at INTEGER,deleted_at INTEGER);
      CREATE TABLE teams(id TEXT PRIMARY KEY); CREATE TABLE team_roles(id TEXT PRIMARY KEY,team_id TEXT,permissions TEXT);
      CREATE TABLE projects(id TEXT PRIMARY KEY,team_id TEXT,deleted_at INTEGER); CREATE TABLE human_threads(id TEXT PRIMARY KEY,account_id TEXT,project_id TEXT);
      INSERT INTO teams VALUES('A'),('B'); INSERT INTO users VALUES('owner','o@x','A','member',NULL,NULL),('admin','a@x','A','admin',NULL,NULL),('guest','g@x','B','member',NULL,NULL);
      INSERT INTO projects VALUES('p','A',NULL); INSERT INTO human_threads VALUES('t','owner','p'),('single','owner','p'),('bot','owner','p');`);
    managedSchema(db);db.exec("DELETE FROM human_thread_managed WHERE thread_id='single'; UPDATE sessions SET bot_id='bot' WHERE id='s-bot'");
    const m=createTeamMemberships(db),s=createSqliteThreadCollaboration(db,m),fence=()=>true;
    for(const threadId of ['single','bot']) {
      assert.equal(s.binding(threadId),null);
      assert.equal(s.enroll({actorId:'owner',threadId,teamId:'A',projectId:'p',now:1,fence}).kind,'denied');
    }
    assert.equal(s.enrolled('t'),false);
    const inv=s.invite({actorId:'owner',threadId:'t',teamId:'A',projectId:'p',version:null,accountId:'guest',scope:'write',expiresAt:100,now:2,fence});
    if(inv.kind!=='ok'||inv.status!=='pending'||typeof inv.id!=='string')throw Error('no pending invite');
    assert.equal(s.invite({actorId:'owner',threadId:'t',teamId:'A',projectId:'p',version:2,accountId:'guest',scope:'write',expiresAt:100,now:3,fence}).kind,'changed');
    assert.equal(s.respond({actorId:'admin',inviteId:inv.id,action:'approve',now:4,fence}).kind,'ok');
    db.exec("UPDATE users SET role='member' WHERE id='admin'");
    assert.equal(s.respond({actorId:'guest',inviteId:inv.id,action:'accept',now:5,fence}).kind,'changed');
    assert.equal(m.resolve('guest','A'),null);
    db.exec("UPDATE users SET role='admin' WHERE id='admin'");
    assert.equal(s.respond({actorId:'guest',inviteId:inv.id,action:'accept',now:6,fence}).kind,'ok');
    assert.equal(s.access('guest','t')?.canRead,true);
    db.exec("UPDATE users SET disabled_at=7 WHERE id='guest'; UPDATE users SET disabled_at=NULL WHERE id='guest'");
    assert.equal(s.access('guest','t')?.canRead,false);
    db.exec("DELETE FROM human_thread_managed WHERE thread_id='t'");
    assert.equal(s.enrolled('t'),true);assert.equal(s.binding('t'),null);assert.equal(s.access('owner','t')?.canManage,false);
  }finally{db.close();}
});

test('pending invitations expire, decline, revoke, and cannot restore a removed team member',()=>{
  const db=new DatabaseSync(':memory:');try {
    db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,email TEXT,team_id TEXT,role TEXT,disabled_at INTEGER,deleted_at INTEGER);
      CREATE TABLE teams(id TEXT PRIMARY KEY); CREATE TABLE team_roles(id TEXT PRIMARY KEY,team_id TEXT,permissions TEXT);
      CREATE TABLE projects(id TEXT PRIMARY KEY,team_id TEXT,deleted_at INTEGER); CREATE TABLE human_threads(id TEXT PRIMARY KEY,account_id TEXT,project_id TEXT);
      INSERT INTO teams VALUES('A'),('B'); INSERT INTO users VALUES('owner','o@x','A','admin',NULL,NULL),('guest','g@x','B','member',NULL,NULL);
      INSERT INTO projects VALUES('p','A',NULL); INSERT INTO human_threads VALUES('t','owner','p');`);
    managedSchema(db);
    const m=createTeamMemberships(db),s=createSqliteThreadCollaboration(db,m),fence=()=>true;
    const mk=(now:number,version:number|null)=>s.invite({actorId:'owner',threadId:'t',projectId:'p',teamId:'A',version,accountId:'guest',scope:'read',expiresAt:now+5,now,fence});
    const first=mk(1,null);if(first.kind!=='ok'||first.status!=='pending'||typeof first.id!=='string')throw Error('no pending invite');
    assert.equal(s.respond({actorId:'guest',inviteId:first.id,action:'accept',now:6,fence}).kind,'denied');
    assert.deepEqual(s.decision('guest',first.id,'invites',6),{id:first.id,teamId:'A',decision:'expired'});
    const second=mk(10,s.access('owner','t')!.version);if(second.kind!=='ok'||second.status!=='pending'||typeof second.id!=='string')throw Error('no pending invite');
    assert.equal(s.respond({actorId:'guest',inviteId:second.id,action:'decline',now:11,fence}).kind,'ok');
    assert.deepEqual(s.decision('guest',second.id,'invites',11),{id:second.id,teamId:'A',decision:'declined'});
    assert.equal(s.respond({actorId:'guest',inviteId:second.id,action:'accept',now:12,fence}).kind,'denied');
    const third=mk(20,s.access('owner','t')!.version);if(third.kind!=='ok'||third.status!=='pending'||typeof third.id!=='string')throw Error('no pending invite');
    assert.equal(s.respond({actorId:'owner',inviteId:third.id,threadId:'wrong',action:'revoke',now:21,fence}).kind,'denied');
    assert.equal(s.respond({actorId:'owner',inviteId:third.id,threadId:'t',action:'revoke',now:21,fence}).kind,'ok');
    assert.deepEqual(s.decision('guest',third.id,'invites',21),{id:third.id,teamId:'A',decision:'revoked'});
    assert.equal(s.respond({actorId:'guest',inviteId:third.id,action:'accept',now:22,fence}).kind,'denied');
    const fourth=mk(30,s.access('owner','t')!.version);if(fourth.kind!=='ok'||fourth.status!=='pending'||typeof fourth.id!=='string')throw Error('no pending invite');
    assert.ok(m.grant('guest','A','member',31));assert.equal(m.revoke('guest','A',32),true);
    assert.equal(s.respond({actorId:'guest',inviteId:fourth.id,action:'accept',now:33,fence}).kind,'denied');
    assert.equal(m.resolve('guest','A'),null);
  }finally{db.close();}
});

test('collaborator-created promoted segment preserves launch identity and rejects corrupted bindings',()=>{
  const db=new DatabaseSync(':memory:');try {
    db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,team_id TEXT,role TEXT,disabled_at INTEGER,deleted_at INTEGER);
      CREATE TABLE teams(id TEXT PRIMARY KEY);CREATE TABLE team_roles(id TEXT PRIMARY KEY,team_id TEXT,permissions TEXT);
      CREATE TABLE projects(id TEXT PRIMARY KEY,team_id TEXT,deleted_at INTEGER);CREATE TABLE human_threads(id TEXT PRIMARY KEY,account_id TEXT,project_id TEXT);
      INSERT INTO teams VALUES('A');INSERT INTO users VALUES('owner','A','admin',NULL,NULL),('guest','A','member',NULL,NULL);
      INSERT INTO projects VALUES('p','A',NULL);INSERT INTO human_threads VALUES('t','owner','p');`);
    managedSchema(db);const m=createTeamMemberships(db),s=createSqliteThreadCollaboration(db,m),fence=()=>true;
    assert.equal(s.invite({actorId:'owner',threadId:'t',teamId:'A',projectId:'p',version:null,accountId:'guest',scope:'write',expiresAt:100,now:1,fence}).kind,'ok');
    db.exec(`INSERT INTO sessions VALUES('s-next','p','guest',NULL,NULL,NULL);
      INSERT INTO human_thread_bindings VALUES('b-next','t','owner','p','s-next','/root','w','worker');
      INSERT INTO human_thread_turns VALUES('turn-next','t','b-next','s-next','d-next');
      INSERT INTO human_thread_intents VALUES('t',1,'guest','turn-next','d-next','b-next','s-next','granted');
      UPDATE human_thread_managed SET binding_id='b-next',session_id='s-next',turn_id='turn-next',delivery_id='d-next',ordinal=1 WHERE thread_id='t';`);
    assert.equal(s.validEnrollment('t'),true);assert.equal(s.access('guest','t')?.canSend,true);assert.equal(s.binding('t')?.sessionId,'s-next');assert.equal(s.binding('t')?.root,'/root');
    db.exec("UPDATE sessions SET created_by='owner' WHERE id='s-next'");assert.equal(s.binding('t'),null);assert.equal(s.access('guest','t')?.canRead,false);
    db.exec("UPDATE sessions SET created_by='guest' WHERE id='s-next'; UPDATE human_thread_bindings SET root='/evil' WHERE id='b-next'");assert.equal(s.binding('t'),null);
    db.exec("UPDATE human_thread_bindings SET root='/root' WHERE id='b-next'; DELETE FROM human_thread_launch_receipts");assert.equal(s.binding('t'),null);assert.equal(s.enrolled('t'),true);assert.equal(s.validEnrollment('t'),false);
  }finally{db.close();}
});

test('team-scoped domain permissions control invitation and transfer, not primary role or stewardship',()=>{
  const db=new DatabaseSync(':memory:');try {
    db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,team_id TEXT,role TEXT,disabled_at INTEGER,deleted_at INTEGER);
      CREATE TABLE teams(id TEXT PRIMARY KEY);CREATE TABLE team_roles(id TEXT PRIMARY KEY,team_id TEXT,permissions TEXT);
      CREATE TABLE projects(id TEXT PRIMARY KEY,team_id TEXT,deleted_at INTEGER);CREATE TABLE human_threads(id TEXT PRIMARY KEY,account_id TEXT,project_id TEXT);
      INSERT INTO teams VALUES('A'),('B');
      INSERT INTO users VALUES('owner','B','member',NULL,NULL),('cross','A','admin',NULL,NULL),('custom','A','admin',NULL,NULL),('guest','A','member',NULL,NULL);
      INSERT INTO team_roles VALUES('r','B','{"team.manage":"own","team.invite":"team"}');
      INSERT INTO projects VALUES('p','B',NULL);INSERT INTO human_threads VALUES('t','owner','p');`);
    managedSchema(db);const m=createTeamMemberships(db),s=createSqliteThreadCollaboration(db,m),fence=()=>true;
    m.grant('cross','B','member',1);m.grant('custom','B','custom:r',1);
    assert.equal(s.enroll({actorId:'owner',threadId:'t',projectId:'p',teamId:'B',now:2,fence}).kind,'ok');
    assert.deepEqual(s.shared('owner'),[{threadId:'t',teamId:'B',scope:'write'}]);
    assert.equal(s.access('owner','t')?.canManage,true);
    assert.equal(s.access('owner','t')?.canTransfer,false);
    assert.equal(s.access('cross','t')?.canTransfer,false);
    assert.equal(s.access('custom','t')?.canTransfer,false);
    assert.equal(s.manage({actorId:'owner',threadId:'t',version:1,action:'transfer',accountId:'cross',now:3,fence}).kind,'denied');
    assert.equal(s.manage({actorId:'custom',threadId:'t',version:1,action:'transfer',accountId:'cross',now:3,fence}).kind,'denied');
    db.exec(`UPDATE team_roles SET permissions='{"team.manage":"team","team.invite":"own"}' WHERE id='r'`);
    assert.equal(s.access('custom','t')?.canTransfer,true);
    assert.equal(s.manage({actorId:'custom',threadId:'t',version:1,action:'transfer',accountId:'cross',now:4,fence}).kind,'ok');
    assert.deepEqual(s.shared('owner'),[]);assert.deepEqual(s.shared('cross'),[{threadId:'t',teamId:'B',scope:'write'}]);
    const inv=s.invite({actorId:'custom',threadId:'t',projectId:'p',teamId:'B',version:2,accountId:'guest',scope:'read',expiresAt:100,now:5,fence});
    assert.equal(inv.kind,'ok');if(inv.kind!=='ok'||inv.status!=='pending'||typeof inv.id!=='string')throw Error('no pending invite');
    assert.equal(s.respond({actorId:'guest',inviteId:inv.id,action:'accept',now:6,fence}).kind,'ok');
    assert.equal(m.resolve('guest','B'),null);
    assert.equal(s.respond({actorId:'custom',inviteId:inv.id,action:'approve',now:7,fence}).kind,'denied');
    db.exec(`UPDATE team_roles SET permissions='{"team.invite":"team"}' WHERE id='r'`);
    assert.equal(s.respond({actorId:'custom',inviteId:inv.id,action:'approve',now:8,fence}).kind,'changed'); // inviter lost management
    assert.equal(s.access('custom','t')?.canTransfer,false);
    m.revoke('custom','B',9);assert.equal(s.access('custom','t')?.canTransfer,false);
    assert.equal(s.manage({actorId:'cross',threadId:'t',version:s.access('cross','t')!.version,action:'transfer',accountId:'owner',now:10,fence}).kind,'denied');
  }finally{db.close();}
});
