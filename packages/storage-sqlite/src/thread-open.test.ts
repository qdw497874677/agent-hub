import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { createSqliteThreadOpen, openFirstEvidence } from './thread-open.ts';

test('explicit empty creation is atomic, scoped, idempotent, and never fabricates execution', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE human_threads(id TEXT PRIMARY KEY, account_id TEXT NOT NULL, project_id TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE sessions(id TEXT PRIMARY KEY);
    CREATE TABLE human_thread_bindings(id TEXT PRIMARY KEY);
    CREATE TABLE human_thread_turns(id TEXT PRIMARY KEY);
    CREATE TABLE human_thread_launch_receipts(id TEXT PRIMARY KEY);
    INSERT INTO human_threads VALUES('source','alice','project',0);`);
  const store = createSqliteThreadOpen(db);
  const input = { accountId:'alice', actorScope:'human', requestKey:'key', source:{kind:'thread' as const,id:'source'}, sourceSessionId:'session', sourceThreadId:'source',
    threadId:'target', projectId:'project', workspaceId:'workspace', workerId:'worker', root:'/work', agentId:'agent', model:'model',
    position:'child' as const, title:'title', semanticHash:'hash', now:1, fence:()=>true };
  assert.equal(store.find('alice','human',input.source,'key'),null);
  assert.equal(store.createEmpty(input).kind,'accepted');
  assert.equal(store.createEmpty({...input,threadId:'ignored'}).kind,'replay');
  assert.equal(store.createEmpty({...input,semanticHash:'different'}).kind,'conflict');
  assert.equal(store.find('alice','human',input.source,'key')?.threadId,'target');
  assert.equal(store.find('bob','human',input.source,'key'),null);
  assert.equal(store.find('alice','agent:grant',input.source,'key'),null);
  assert.equal(store.find('alice','human',{kind:'session',id:'source'},'key'),null);
  assert.equal(store.byThread('target')?.parentThreadId,'source');
  assert.equal(store.createEmpty({...input,requestKey:'mismatch',threadId:'mismatch',sourceThreadId:'target'}).kind,'conflict');
  assert.throws(()=>db.exec("UPDATE human_thread_open_records SET project_id='other'"),/immutable thread open record/);
  assert.equal(Number(db.prepare('SELECT count(*) n FROM human_threads').get()!.n),2);
  assert.equal(Number(db.prepare('SELECT count(*) n FROM human_thread_open_records').get()!.n),1);
  for (const table of ['sessions','human_thread_bindings','human_thread_turns','human_thread_launch_receipts']) assert.equal(Number(db.prepare(`SELECT count(*) n FROM ${table}`).get()!.n),0);
  assert.equal(store.createEmpty({...input,requestKey:'other',threadId:'other',position:'topLevel',fence:()=>false}).kind,'changed');
  assert.equal(store.byThread('other'),null);
  assert.equal(store.createEmpty({...input,requestKey:'rollback',threadId:'rollback',commit:()=>false}).kind,'changed');
  assert.equal(store.byThread('rollback'),null);
  assert.equal(store.createEmpty({...input,commit:()=>{throw new Error('must not run on replay');}}).kind,'replay');
  db.close();
});

test('late failure rolls back both the thread and explicit creation evidence', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON; CREATE TABLE human_threads(id TEXT PRIMARY KEY, account_id TEXT NOT NULL, project_id TEXT NOT NULL, created_at INTEGER NOT NULL)');
  const store=createSqliteThreadOpen(db);
  db.exec("CREATE TRIGGER fail_open BEFORE INSERT ON human_thread_open_records BEGIN SELECT RAISE(ABORT, 'failure'); END");
  assert.throws(()=>store.createEmpty({accountId:'a',actorScope:'human',requestKey:'k',source:{kind:'session',id:'s'},sourceSessionId:'s',sourceThreadId:null,threadId:'t',projectId:'p',workspaceId:'ws',workerId:'w',root:'/w',agentId:'a',model:'m',position:'topLevel',semanticHash:'hash',now:1,fence:()=>true}),/failure/);
  assert.equal(Number(db.prepare('SELECT count(*) n FROM human_threads').get()!.n),0);
  db.close();
});

test('pending intent and frozen fork commit atomically and cannot be mutated',()=>{
  const db=new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE human_threads(id TEXT PRIMARY KEY,account_id TEXT,project_id TEXT,created_at INTEGER);
    CREATE TABLE human_thread_bindings(id TEXT,thread_id TEXT,session_id TEXT); CREATE TABLE sessions(id TEXT,status TEXT);
    CREATE TABLE message_delivery(session_id TEXT,state TEXT); CREATE TABLE fork_evidence(thread_id TEXT);
    INSERT INTO human_threads VALUES('root','a','p',0);`);
  const s=createSqliteThreadOpen(db),author={kind:'agent' as const,id:'a',sourceSessionId:'s',sourceTurnId:'turn',sourceDeliveryId:'d',grantId:'g'};
  const input={accountId:'a',actorScope:JSON.stringify(['agent','s','turn','d','g']),requestKey:'k',source:{kind:'session' as const,id:'s'},sourceSessionId:'s',sourceThreadId:'root',threadId:'t',projectId:'p',workspaceId:'ws',workerId:'w',root:'/w',agentId:'a',model:'m',position:'topLevel' as const,contextKind:'fork' as const,semanticHash:'hash',now:1,fence:()=>true,commit:()=>{db.prepare('INSERT INTO fork_evidence VALUES(?)').run('t');return true;}};
  const intent={messageId:'k',text:'private task',author};
  db.exec("CREATE TRIGGER reject_intent BEFORE INSERT ON thread_open_pending_first BEGIN SELECT RAISE(ABORT,'intent failure'); END");
  assert.throws(()=>s.createPending(input,intent),/intent failure/);
  for(const table of ['human_thread_open_records','thread_open_agent_quota','thread_open_pending_first','fork_evidence']) assert.equal(Number(db.prepare(`SELECT count(*) n FROM ${table}`).get()!.n),0);
  assert.equal(Number(db.prepare("SELECT count(*) n FROM human_threads WHERE id='t'").get()!.n),0);
  db.exec('DROP TRIGGER reject_intent');assert.equal(s.createPending(input,intent).kind,'accepted');
  assert.deepEqual(s.pendingFirst('t'),intent);assert.throws(()=>db.exec("UPDATE thread_open_pending_first SET text='changed'"),/immutable pending first/);
  assert.throws(()=>db.exec('DELETE FROM thread_open_pending_first'),/immutable pending first/);
  assert.equal(s.createPending({...input,threadId:'another',commit:()=>{throw Error('unexpected replay commit');}},intent).kind,'replay');
  db.close();
});

test('agent limits are atomic, replay-safe, scope-bound and fail closed',()=>{
  const db=new DatabaseSync(':memory:');
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE human_threads(id TEXT PRIMARY KEY,account_id TEXT,project_id TEXT,created_at INTEGER);
    CREATE TABLE human_thread_bindings(id TEXT PRIMARY KEY,thread_id TEXT,session_id TEXT);
    CREATE TABLE sessions(id TEXT PRIMARY KEY,status TEXT);
    CREATE TABLE message_delivery(session_id TEXT,state TEXT);
    INSERT INTO human_threads VALUES('root','alice','p',0),('root2','alice','p',0);`);
  const limits={maxDepth:3,maxSourceConcurrent:2,maxAccountConcurrent:3,maxPerTurn:2};
  const s=createSqliteThreadOpen(db,undefined,limits);
  const input=(id:string,sourceThreadId='root',session='s',turn='turn')=>({accountId:'alice',actorScope:JSON.stringify(['agent',session,turn,'delivery','grant']),requestKey:id,source:{kind:'session' as const,id:session},sourceSessionId:session,sourceThreadId,threadId:id,projectId:'p',workspaceId:'ws',workerId:'w',root:'/w',agentId:'a',model:'m',position:'topLevel' as const,semanticHash:id,now:1,fence:()=>true});
  assert.equal(s.createEmpty(input('one')).kind,'accepted');
  assert.equal(s.createEmpty(input('two')).kind,'accepted');
  assert.equal(s.createEmpty({...input('one'),threadId:'different'}).kind,'replay');
  assert.equal(s.createEmpty({...input('one'),semanticHash:'changed'}).kind,'conflict');
  assert.equal(s.createEmpty(input('three','root','other-session','other-turn')).kind,'conflict');
  assert.equal(s.createEmpty(input('turn-limit','root2')).kind,'conflict');
  assert.equal(s.createEmpty(input('three','root2','s2','t2')).kind,'accepted');
  assert.equal(s.createEmpty(input('account-limit','root2','s3','t3')).kind,'conflict');
  assert.equal(s.createWithFirst(input('send-limit','root2','s3','t3'),{threadId:'send-limit',accountId:'alice',fence:()=>true} as never).kind,'conflict');
  assert.equal(Number(db.prepare("SELECT count(*) n FROM human_threads WHERE id='send-limit'").get()!.n),0);
  assert.equal(s.createEmpty({...input('human'),actorScope:'human'}).kind,'accepted');
  assert.equal(Number(db.prepare("SELECT count(*) n FROM human_threads WHERE id='account-limit'").get()!.n),0);
  db.exec("INSERT INTO sessions VALUES('finished','done'); INSERT INTO human_thread_bindings VALUES('b','one','finished'); INSERT INTO message_delivery VALUES('finished','held');");
  assert.equal(s.createEmpty(input('held','root','s4','t4')).kind,'conflict');
  db.exec("UPDATE message_delivery SET state='delivered'");
  assert.equal(s.createEmpty(input('available','root','s4','t4')).kind,'accepted');
  const reopened=createSqliteThreadOpen(db,undefined,limits);
  assert.equal(reopened.createEmpty(input('available','root','s4','t4')).kind,'replay');
  assert.equal(reopened.createEmpty({...input('bad'),actorScope:'agent'}).kind,'conflict');
  assert.equal(createSqliteThreadOpen(db,undefined,{...limits,maxDepth:NaN}).createEmpty(input('bad-config')).kind,'conflict');
  db.close();
});

test('agent depth follows real source ancestry even for top-level and failed commits do not consume quota',()=>{
  const db=new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE human_threads(id TEXT PRIMARY KEY,account_id TEXT,project_id TEXT,created_at INTEGER);
    CREATE TABLE human_thread_bindings(id TEXT PRIMARY KEY,thread_id TEXT,session_id TEXT); CREATE TABLE sessions(id TEXT PRIMARY KEY,status TEXT);
    CREATE TABLE message_delivery(session_id TEXT,state TEXT); INSERT INTO human_threads VALUES('root','alice','p',0);`);
  const s=createSqliteThreadOpen(db,undefined,{maxDepth:3,maxSourceConcurrent:10,maxAccountConcurrent:10,maxPerTurn:10});
  const item=(id:string,parent:string)=>({accountId:'alice',actorScope:JSON.stringify(['agent','s-'+parent,'turn','delivery','grant']),requestKey:id,source:{kind:'session' as const,id:'s-'+parent},sourceSessionId:'s-'+parent,sourceThreadId:parent,threadId:id,projectId:'p',workspaceId:'ws',workerId:'w',root:'/w',agentId:'a',model:'m',position:'topLevel' as const,semanticHash:id,now:1,fence:()=>true});
  assert.equal(s.createEmpty({...item('rollback','root'),commit:()=>false}).kind,'changed');
  assert.equal(Number(db.prepare('SELECT count(*) n FROM thread_open_agent_quota').get()!.n),0);
  assert.equal(s.createEmpty(item('child','root')).kind,'accepted');
  assert.equal(s.createEmpty(item('grandchild','child')).kind,'accepted');
  assert.equal(s.createEmpty(item('too-deep','grandchild')).kind,'conflict');
  assert.equal(Number(db.prepare("SELECT count(*) n FROM human_threads WHERE id='too-deep'").get()!.n),0);
  db.close();
});

test('unknown durable first author kind is rejected even with an otherwise matching agent hash',()=>{
  const db=new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE human_threads(id,account_id,project_id);
    CREATE TABLE human_thread_open_records(thread_id,account_id,project_id,workspace_id,worker_id,root,agent_id,model,actor_scope,source_kind,source_id,source_session_id,source_thread_id,context_kind);
    CREATE TABLE thread_open_first(thread_id,account_id,binding_id,session_id,turn_id,delivery_id,seq,message_id,semantic_hash,delivery_hash,author_kind,author_id,source_session_id,source_turn_id,source_delivery_id,grant_id);
    CREATE TABLE human_thread_bindings(id,thread_id,session_id,account_id,project_id,workspace_id,worker_id,root,agent_id,model);
    CREATE TABLE sessions(id,origin_project_id,created_by,workspace_id,worker_id,agent_id,model,task_id,bot_id,group_id);
    CREATE TABLE human_thread_turns(id,thread_id,binding_id,session_id,delivery_id,seq);
    CREATE TABLE journal(session_id,seq,type,payload); CREATE TABLE message_delivery(id,session_id,seq,kind,payload);
    CREATE TABLE human_thread_launch_receipts(thread_id);
    INSERT INTO human_threads VALUES('t','a','p'); INSERT INTO human_thread_open_records VALUES('t','a','p','ws','w','/w','agent','m','human','session','src','src',NULL,'fresh');
    INSERT INTO human_thread_bindings VALUES('b','t','s','a','p','ws','w','/w','agent','m'); INSERT INTO sessions VALUES('s','p','a','ws','w','agent','m',NULL,NULL,NULL);
    INSERT INTO human_thread_turns VALUES('turn','t','b','s','d',1);
    INSERT INTO journal VALUES('s',1,'prompt','{"kind":"prompt","text":"hi","clientMessageId":"msg","promptActor":"system"}');
    INSERT INTO message_delivery VALUES('d','s',1,'prompt','{"text":"hi","parts":[]}');`);
  const author={kind:'agent',id:'a',sourceSessionId:'src',sourceTurnId:'st',sourceDeliveryId:'sd',grantId:'g'};
  const semantic=createHash('sha256').update(JSON.stringify(['msg','hi',author])).digest('hex');
  db.prepare('INSERT INTO thread_open_first VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('t','a','b','s','turn','d',1,'msg',semantic,createHash('sha256').update('hi').digest('hex'),'agent','a','src','st','sd','g');
  assert.equal(openFirstEvidence(db,'t')?.authorKind,'agent');
  db.exec("UPDATE thread_open_first SET author_kind='unknown'");
  assert.equal(openFirstEvidence(db,'t'),null);
  db.close();
});
