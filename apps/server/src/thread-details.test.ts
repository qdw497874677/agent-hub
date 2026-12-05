import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Hono } from 'hono';
import { asLoginId, asTeamId, asUserId, createAccessPolicy, type Principal } from '@agent-hub/domain';
import { inMemoryDeps } from '@agent-hub/domain/testing';
import { openSqliteStore, createSqliteThreadTurns } from '@agent-hub/storage-sqlite';
import { createThreadDetailsService, installThreadDetailsRoutes } from './thread-details.ts';

test('an independent Thread invite reveals no project or machine, and revocation removes the details', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'thread-details-reader-'));
  const store = openSqliteStore(join(dir, 'db'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const owner: Principal = { user: { id: asUserId('owner'), displayName:'Owner', email:'owner@test.invalid', role:'owner', passwordHash:null, emailVerifiedAt:1, disabledAt:null, deletedAt:null, createdAt:1, teamId:asTeamId('team'), clusterAdmin:true }, loginId:asLoginId('local') };
  const reader: Principal = { ...owner, user:{ ...owner.user, id:asUserId('reader'), email:'reader@test.invalid', role:'member', teamId:asTeamId('other'), clusterAdmin:false } };
  await store.users.save(owner.user); await store.users.save(reader.user);
  store.db.exec(`INSERT INTO projects(id,name,root_path,created_at,team_id,created_by) VALUES('p','Private','/secret/checkout',1,'team','owner');
    INSERT INTO human_threads VALUES('t','owner','p',1);
    INSERT INTO sessions(id,agent_id,model,origin_kind,status,last_seq,created_at,updated_at,created_by,origin_project_id) VALUES('s','agent','model','root','running',0,1,1,'owner','p');
    INSERT INTO human_thread_bindings VALUES('b','t','s','owner','p','w','worker','/secret/checkout','agent','model','{}');
    INSERT INTO human_thread_turns VALUES('turn','t','b','s','d',1);
    INSERT INTO human_thread_launch_receipts VALUES('owner','draft','cmd',1,'t','b','turn','s','d','hash');`);
  const world = inMemoryDeps();
  const access = createAccessPolicy({users:store.users,settings:store.settings,enrollment:store.enrollment,gateway:world.deps.gateway});
  const deps = {...world.deps,access,projects:store.projects,sessions:store.sessions};
  let invited = true;
  let observeRead = () => {};
  const service = createThreadDetailsService(deps, store, {
    current:id=>createSqliteThreadTurns(store.db).byThread(id),
    shared:id=>id==='t', canonical:id=>id==='t',
    grant:(account,id)=> { observeRead(); return account==='reader' && id==='t' && invited ? {projectId:'p',teamId:'team',canRead:true} : null; },
  });
  const app = new Hono(); installThreadDetailsRoutes(app,service,()=>reader);
  const get = (url:string, account='reader') => app.request(url, { headers:{'x-hub-expected-account':account} });
  const response = await get('/api/threads/t/details?include=tasks,limits,context,load');
  assert.equal(response.status,200);
  assert.equal(response.headers.get('cache-control'),'no-store');
  assert.deepEqual(await response.json(), {subject:{kind:'thread',id:'t'},automationThreadId:'t'});
  assert.equal((await get('/api/sessions/s/details')).status,404);
  assert.equal((await get('/api/threads/t/details','owner')).status,403);
  // An unrelated event arriving during a read must not masquerade as revocation.
  store.db.exec('CREATE TEMP TABLE unrelated_activity (n INTEGER)');
  let reads = 0;
  observeRead = () => { if (++reads===1) store.db.exec('INSERT INTO unrelated_activity VALUES (1)'); };
  assert.equal((await get('/api/threads/t/details')).status,200);
  reads = 0;
  observeRead = () => { if (++reads===2) invited=false; };
  assert.equal((await get('/api/threads/t/details')).status,404);
  observeRead = () => {};
  invited = false;
  assert.equal((await get('/api/threads/t/details')).status,404);
});
