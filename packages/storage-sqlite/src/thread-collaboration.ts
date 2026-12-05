import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { asLoginId, asTeamId, asUserId, can, type CustomRole, type RolePermissions } from '@agent-hub/domain';
import type { TeamMemberships } from './team-memberships.ts';
import { inTransaction } from './tx.ts';

export type CollaborationScope = 'read' | 'write';
type Fence = () => boolean;
type Result = {kind:'ok'} | {kind:'denied'|'changed'|'invalid'};
export type CollaborationAccess = {canRead:boolean;canSend:boolean;canManage:boolean;canTransfer:boolean;stewardId:string;teamId:string;projectId:string;audience:'project';archived:boolean;version:number};

/** Requires the canonical account, project, Thread and role schemas to have been initialized. */
export function createSqliteThreadCollaboration(db:DatabaseSync, memberships:TeamMemberships) {
  db.exec(`CREATE TABLE IF NOT EXISTS human_thread_collaboration (
    thread_id TEXT PRIMARY KEY REFERENCES human_threads(id), project_id TEXT NOT NULL, team_id TEXT NOT NULL,
    steward_id TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS human_thread_collaborators (
      thread_id TEXT NOT NULL REFERENCES human_thread_collaboration(thread_id), account_id TEXT NOT NULL,
      scope TEXT NOT NULL CHECK(scope IN ('read','write')), revoked_at INTEGER, PRIMARY KEY(thread_id,account_id));
    CREATE TABLE IF NOT EXISTS human_thread_collaboration_invites (
      id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES human_thread_collaboration(thread_id),
      team_id TEXT NOT NULL, account_id TEXT NOT NULL, inviter_id TEXT NOT NULL, scope TEXT NOT NULL CHECK(scope IN ('read','write')),
      expires_at INTEGER NOT NULL, accepted_at INTEGER, approved_at INTEGER, approver_id TEXT, state TEXT NOT NULL,
      created_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS collaboration_invite_account ON human_thread_collaboration_invites(account_id,state);
    CREATE TABLE IF NOT EXISTS human_thread_collaboration_audit (
      id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, actor_id TEXT NOT NULL, action TEXT NOT NULL, target_id TEXT, at INTEGER NOT NULL);
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS collaboration_bindings_by_thread ON human_thread_bindings(thread_id);
    CREATE INDEX IF NOT EXISTS collaboration_receipts_by_thread ON human_thread_launch_receipts(thread_id);`);
  if (!db.prepare('PRAGMA table_info(human_thread_collaboration_invites)').all().some(r=>r.name==='approver_id')) {
    db.exec('ALTER TABLE human_thread_collaboration_invites ADD COLUMN approver_id TEXT');
  }
  if (!db.prepare('PRAGMA table_info(human_thread_collaboration_invites)').all().some(r=>r.name==='decision_actor_id')) {
    db.exec('ALTER TABLE human_thread_collaboration_invites ADD COLUMN decision_actor_id TEXT');
  }
  db.exec(`CREATE TRIGGER IF NOT EXISTS collaboration_membership_revoked_update AFTER UPDATE OF revoked_at ON team_memberships
    WHEN NEW.revoked_at IS NOT NULL AND OLD.revoked_at IS NULL BEGIN
      UPDATE human_thread_collaborators SET revoked_at=NEW.revoked_at WHERE account_id=NEW.account_id AND revoked_at IS NULL AND thread_id IN (SELECT thread_id FROM human_thread_collaboration WHERE team_id=NEW.team_id);
      UPDATE human_thread_collaboration_invites SET state='revoked' WHERE state='pending' AND team_id=NEW.team_id AND (account_id=NEW.account_id OR inviter_id=NEW.account_id OR approver_id=NEW.account_id);
      UPDATE human_thread_collaboration SET steward_id='',version=version+1 WHERE team_id=NEW.team_id AND steward_id=NEW.account_id;
    END;
    CREATE TRIGGER IF NOT EXISTS collaboration_membership_revoked_insert AFTER INSERT ON team_memberships
    WHEN NEW.revoked_at IS NOT NULL BEGIN
      UPDATE human_thread_collaborators SET revoked_at=NEW.revoked_at WHERE account_id=NEW.account_id AND revoked_at IS NULL AND thread_id IN (SELECT thread_id FROM human_thread_collaboration WHERE team_id=NEW.team_id);
      UPDATE human_thread_collaboration_invites SET state='revoked' WHERE state='pending' AND team_id=NEW.team_id AND (account_id=NEW.account_id OR inviter_id=NEW.account_id OR approver_id=NEW.account_id);
      UPDATE human_thread_collaboration SET steward_id='',version=version+1 WHERE team_id=NEW.team_id AND steward_id=NEW.account_id;
    END;
    CREATE TRIGGER IF NOT EXISTS collaboration_user_disabled AFTER UPDATE OF disabled_at,deleted_at ON users
    WHEN (NEW.disabled_at IS NOT NULL OR NEW.deleted_at IS NOT NULL) AND OLD.disabled_at IS NULL AND OLD.deleted_at IS NULL BEGIN
      UPDATE human_thread_collaborators SET revoked_at=COALESCE(NEW.disabled_at,NEW.deleted_at) WHERE account_id=NEW.id AND revoked_at IS NULL;
      UPDATE human_thread_collaboration_invites SET state='revoked' WHERE state='pending' AND (account_id=NEW.id OR inviter_id=NEW.id OR approver_id=NEW.id);
      UPDATE human_thread_collaboration SET steward_id='',version=version+1 WHERE steward_id=NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS collaboration_legacy_team_changed AFTER UPDATE OF team_id ON users
    WHEN OLD.team_id IS NOT NULL AND OLD.team_id IS NOT NEW.team_id AND NOT EXISTS (SELECT 1 FROM team_memberships WHERE account_id=NEW.id AND team_id=OLD.team_id AND revoked_at IS NULL) BEGIN
      UPDATE human_thread_collaborators SET revoked_at=0 WHERE account_id=NEW.id AND revoked_at IS NULL AND thread_id IN (SELECT thread_id FROM human_thread_collaboration WHERE team_id=OLD.team_id);
      UPDATE human_thread_collaboration_invites SET state='revoked' WHERE state='pending' AND team_id=OLD.team_id AND (account_id=NEW.id OR inviter_id=NEW.id OR approver_id=NEW.id);
      UPDATE human_thread_collaboration SET steward_id='',version=version+1 WHERE team_id=OLD.team_id AND steward_id=NEW.id;
    END;`);
  const audit = (thread:string, actor:string, action:string, target:string|null, now:number) => db.prepare('INSERT INTO human_thread_collaboration_audit VALUES(?,?,?,?,?,?)').run(randomUUID(),thread,actor,action,target,now);
  const enabled = (id:string) => !!db.prepare('SELECT 1 FROM users WHERE id=? AND disabled_at IS NULL AND deleted_at IS NULL').get(id);
  const roleAllows = (accountId:string, teamId:string, permission:'team.manage'|'team.invite') => {
    const membership=memberships.resolve(accountId,teamId);
    if(!membership)return false;
    let customRole:CustomRole|null=null;
    if(membership.role.startsWith('custom:')) {
      const id=membership.role.slice(7);
      const row=db.prepare('SELECT permissions FROM team_roles WHERE id=? AND team_id=?').get(id,teamId);
      if(!row)return false;
      try {
        const permissions:unknown=JSON.parse(String(row.permissions));
        if(!permissions||typeof permissions!=='object'||Array.isArray(permissions))return false;
        customRole={id,teamId,name:'',permissions:permissions as RolePermissions,createdBy:'',createdAt:0,updatedAt:0};
      } catch {return false;}
    }
    // This is a target-team role projection, not the caller's primary-team principal.
    // No token, cluster privilege or unrelated explicit grants enter the decision.
    return can({user:{id:asUserId(accountId),email:'',displayName:'',role:membership.role,passwordHash:null,emailVerifiedAt:null,disabledAt:null,createdAt:0,teamId:asTeamId(teamId),clusterAdmin:false,deletedAt:null},loginId:asLoginId('thread-collaboration'),customRole,grants:[]},permission,{kind:'team',id:teamId,teamId});
  };
  const canonical = (threadId:string) => db.prepare(`SELECT t.account_id AS ownerId,t.project_id AS projectId,p.team_id AS teamId,b.root,b.workspace_id AS workspaceId,b.worker_id AS workerId,b.session_id AS sessionId
    FROM human_threads t JOIN projects p ON p.id=t.project_id AND p.deleted_at IS NULL
    JOIN human_thread_managed m ON m.thread_id=t.id AND m.account_id=t.account_id AND m.project_id=t.project_id
    JOIN human_thread_launch_receipts r ON r.thread_id=t.id AND r.account_id=t.account_id
    JOIN human_thread_bindings original ON original.id=r.binding_id AND original.thread_id=t.id AND original.account_id=t.account_id AND original.project_id=t.project_id AND original.session_id=r.session_id
    JOIN human_thread_turns first ON first.id=r.turn_id AND first.thread_id=t.id AND first.binding_id=original.id AND first.session_id=original.session_id AND first.delivery_id=r.delivery_id
    JOIN sessions source ON source.id=original.session_id AND source.origin_project_id=t.project_id AND source.created_by=t.account_id AND source.bot_id IS NULL AND source.group_id IS NULL AND source.task_id IS NULL
    JOIN human_thread_bindings b ON b.id=m.binding_id AND b.thread_id=t.id AND b.account_id=t.account_id AND b.project_id=t.project_id AND b.session_id=m.session_id
    JOIN human_thread_turns active ON active.id=m.turn_id AND active.thread_id=t.id AND active.binding_id=b.id AND active.session_id=b.session_id AND active.delivery_id=m.delivery_id
    JOIN sessions s ON s.id=b.session_id AND s.origin_project_id=t.project_id AND s.bot_id IS NULL AND s.group_id IS NULL AND s.task_id IS NULL
    WHERE t.id=? AND (SELECT count(*) FROM (SELECT 1 FROM human_thread_launch_receipts x WHERE x.thread_id=t.id LIMIT 2))=1
      AND b.root=original.root AND b.workspace_id=original.workspace_id AND b.worker_id=original.worker_id
      AND (b.id=original.id OR EXISTS (SELECT 1 FROM human_thread_intents i WHERE i.thread_id=t.id AND i.binding_id=b.id AND i.session_id=b.session_id AND i.account_id=s.created_by AND i.state IN ('granted','completed','not-sent')))
      AND (m.ordinal=0 AND m.turn_id=r.turn_id AND m.delivery_id=r.delivery_id OR EXISTS (SELECT 1 FROM human_thread_intents i WHERE i.thread_id=t.id AND i.ordinal=m.ordinal AND i.turn_id=m.turn_id AND i.delivery_id=m.delivery_id AND i.binding_id=b.id AND i.session_id=b.session_id AND i.state IN ('granted','completed','not-sent')))`).get(threadId);
  const info = (threadId:string) => db.prepare('SELECT * FROM human_thread_collaboration WHERE thread_id=?').get(threadId);
  const valid = (r:ReturnType<typeof info>) => {if(!r)return false;const b=canonical(String(r.thread_id));return !!b&&b.projectId===r.project_id&&b.teamId===r.team_id;};
  const access = (accountId:string,threadId:string):CollaborationAccess|null => {
    const r=info(threadId); if(!r)return null;
    const teamId=String(r.team_id), stewardId=String(r.steward_id), archived=!!r.archived;
    const member=valid(r)&&enabled(accountId)&&!!memberships.resolve(accountId,teamId);
    const manager=!!member&&roleAllows(accountId,teamId,'team.manage');
    const steward=!!member&&stewardId===accountId;
    const grant=member?db.prepare('SELECT scope FROM human_thread_collaborators WHERE thread_id=? AND account_id=? AND revoked_at IS NULL').get(threadId,accountId):undefined;
    return {canRead:!!(manager||steward||grant),canSend:!archived&&!!(steward||grant?.scope==='write'),canManage:!!(manager||steward),canTransfer:manager&&!archived,stewardId,teamId,projectId:String(r.project_id),audience:'project',archived,version:Number(r.version)};
  };
  const enrollInner = (i:{actorId:string;threadId:string;projectId:string;teamId:string;now:number;fence:Fence}):Result => {
    if(!i.fence())return {kind:'changed'};
    const row=canonical(i.threadId);
    if(!row||row.projectId!==i.projectId||row.teamId!==i.teamId||!enabled(i.actorId)||!memberships.resolve(i.actorId,i.teamId)||
      (row.ownerId!==i.actorId&&!roleAllows(i.actorId,i.teamId,'team.manage'))) return {kind:'denied'};
    if(info(i.threadId))return {kind:'changed'};
    db.prepare('INSERT INTO human_thread_collaboration(thread_id,project_id,team_id,steward_id) VALUES(?,?,?,?)').run(i.threadId,i.projectId,i.teamId,String(row.ownerId));
    audit(i.threadId,i.actorId,'enroll',null,i.now);return {kind:'ok'};
  };
  const bump=(id:string)=>db.prepare('UPDATE human_thread_collaboration SET version=version+1 WHERE thread_id=?').run(id);
  const check=(actorId:string,threadId:string,version:number,fence:Fence, allowArchived=false):Result => {
    if(!fence())return {kind:'changed'};
    const a=access(actorId,threadId);
    if(!a?.canManage)return {kind:'denied'};
    if(a.version!==version||(!allowArchived&&a.archived))return {kind:'changed'};
    return {kind:'ok'};
  };
  return {
    access,
    enrolled(threadId:string) { return !!info(threadId); },
    validEnrollment(threadId:string) { return valid(info(threadId)); },
    binding(threadId:string) {
      const r=canonical(threadId);
      return r&&r.teamId?{ownerId:String(r.ownerId),projectId:String(r.projectId),teamId:String(r.teamId),root:String(r.root),workspaceId:String(r.workspaceId),workerId:String(r.workerId),sessionId:String(r.sessionId),threadId}:null;
    },
    /** Enumerate the complete, bounded canonical history before first publication. */
    sourceSessions(threadId:string):string[]|null {
      const current=canonical(threadId);if(!current)return null;
      const receipt=db.prepare('SELECT binding_id,session_id FROM human_thread_launch_receipts WHERE thread_id=?').get(threadId);
      if(!receipt)return null;
      const bindings=db.prepare(`SELECT b.id,b.session_id,b.account_id,b.project_id,b.root,b.workspace_id,b.worker_id,
        s.id AS actual_session,s.origin_project_id,s.created_by,s.bot_id,s.group_id,s.task_id
        FROM human_thread_bindings b LEFT JOIN sessions s ON s.id=b.session_id WHERE b.thread_id=? LIMIT 1002`).all(threadId);
      const intents=db.prepare(`SELECT i.account_id,i.binding_id,i.session_id,i.state,i.turn_id,i.delivery_id,t.id AS actual_turn,t.thread_id AS turn_thread,t.binding_id AS turn_binding,t.session_id AS turn_session,t.delivery_id AS turn_delivery
        FROM human_thread_intents i LEFT JOIN human_thread_turns t ON t.id=i.turn_id WHERE i.thread_id=? LIMIT 1001`).all(threadId);
      if(bindings.length===0||bindings.length>1001||intents.length>1000)return null;
      const found=new Map<string,{sessionId:string;author:string}>();
      for(const b of bindings) {
        if(typeof b.id!=='string'||typeof b.session_id!=='string'||typeof b.created_by!=='string'||b.actual_session!==b.session_id||b.account_id!==current.ownerId||b.project_id!==current.projectId||b.origin_project_id!==current.projectId||b.root!==current.root||b.workspace_id!==current.workspaceId||b.worker_id!==current.workerId||b.bot_id!==null||b.group_id!==null||b.task_id!==null||found.has(b.id))return null;
        found.set(b.id,{sessionId:b.session_id,author:b.created_by});
      }
      const original=found.get(String(receipt.binding_id));
      if(!original||original.sessionId!==receipt.session_id||original.author!==current.ownerId)return null;
      const admitted=new Set<string>();
      for(const i of intents) {
        if(i.binding_id===null&&i.session_id===null) {if(i.state!=='queued'&&i.state!=='not-sent')return null;continue;}
        if(typeof i.binding_id!=='string'||typeof i.session_id!=='string'||!['granted','completed','not-sent'].includes(String(i.state)))return null;
        const binding=found.get(i.binding_id);
        if(!binding||binding.sessionId!==i.session_id||i.actual_turn!==i.turn_id||i.turn_thread!==threadId||i.turn_binding!==i.binding_id||i.turn_session!==i.session_id||i.turn_delivery!==i.delivery_id)return null;
        if(i.account_id===binding.author)admitted.add(i.binding_id);
      }
      for(const [id] of found)if(id!==receipt.binding_id&&!admitted.has(id))return null;
      return [...new Set([...found.values()].map(b=>b.sessionId))];
    },
    canEnroll(accountId:string,threadId:string) {
      const r=canonical(threadId);
      return !!r&&typeof r.teamId==='string'&&enabled(accountId)&&!!memberships.resolve(accountId,r.teamId)&&(r.ownerId===accountId||roleAllows(accountId,r.teamId,'team.manage'));
    },
    version:()=>{const r=db.prepare('SELECT total_changes() AS local, data_version AS external FROM pragma_data_version').get()!;return `${r.local}:${r.external}`;},
    enroll(i:{actorId:string;threadId:string;projectId:string;teamId:string;now:number;fence:Fence}) {return inTransaction(db,()=>enrollInner(i));},
    invite(i:{actorId:string;threadId:string;projectId:string;teamId:string;version:number|null;accountId?:string;email?:string;scope:CollaborationScope;expiresAt:number;now:number;fence:Fence}) {
      return inTransaction(db,()=>{
        db.exec('SAVEPOINT invite_attempt');
        const work=()=>{
        if(!Number.isSafeInteger(i.expiresAt)||i.expiresAt<=i.now||!['read','write'].includes(i.scope)||!!i.accountId===!!i.email)return {kind:'invalid' as const};
        if(i.version===null){const result=enrollInner(i);if(result.kind!=='ok')return result;} else {const result=check(i.actorId,i.threadId,i.version,i.fence);if(result.kind!=='ok')return result;}
        const a=access(i.actorId,i.threadId)!;
        if(a.teamId!==i.teamId||a.projectId!==i.projectId)return {kind:'changed' as const};
        const target=i.accountId?db.prepare('SELECT id FROM users WHERE id=? AND disabled_at IS NULL AND deleted_at IS NULL').get(i.accountId):db.prepare('SELECT id FROM users WHERE email=? AND disabled_at IS NULL AND deleted_at IS NULL').get(i.email!);
        if(!target)return {kind:'invalid' as const};
        const accountId=String(target.id);
        if(Number(db.prepare("SELECT count(*) AS n FROM human_thread_collaboration_invites WHERE thread_id=? AND state='pending' AND expires_at>?").get(i.threadId,i.now)!.n)>=100)return {kind:'invalid' as const};
        if(db.prepare("SELECT 1 FROM human_thread_collaboration_invites WHERE thread_id=? AND account_id=? AND state='pending' AND expires_at>?").get(i.threadId,accountId,i.now))return {kind:'changed' as const};
        db.prepare("UPDATE human_thread_collaboration_invites SET state='expired' WHERE thread_id=? AND state='pending' AND expires_at<=?").run(i.threadId,i.now);
        if(memberships.resolve(accountId,a.teamId)) {
          db.prepare(`INSERT INTO human_thread_collaborators VALUES(?,?,?,NULL) ON CONFLICT(thread_id,account_id) DO UPDATE SET scope=excluded.scope,revoked_at=NULL`).run(i.threadId,accountId,i.scope);
          audit(i.threadId,i.actorId,'grant',accountId,i.now);bump(i.threadId);
          return {kind:'ok' as const, status:'granted' as const};
        }
        const id=randomUUID(),approved=roleAllows(i.actorId,a.teamId,'team.invite')?i.now:null;
        db.prepare('INSERT INTO human_thread_collaboration_invites(id,thread_id,team_id,account_id,inviter_id,scope,expires_at,accepted_at,approved_at,approver_id,state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(id,i.threadId,a.teamId,accountId,i.actorId,i.scope,i.expiresAt,null,approved,approved!==null?i.actorId:null,'pending',i.now);
        audit(i.threadId,i.actorId,'invite',accountId,i.now);bump(i.threadId);
        return {kind:'ok' as const,status:'pending' as const,id};
        };
        const result=work();
        if(result.kind!=='ok')db.exec('ROLLBACK TO invite_attempt');
        db.exec('RELEASE invite_attempt');
        return result;
      });
    },
    members(actorId:string,threadId:string) {
      if(!access(actorId,threadId)?.canManage)return null;
      return db.prepare('SELECT account_id AS accountId,scope FROM human_thread_collaborators WHERE thread_id=? AND revoked_at IS NULL ORDER BY account_id').all(threadId) as unknown as {accountId:string;scope:CollaborationScope}[];
    },
    invitations(actorId:string,threadId:string,now:number) {
      if(!access(actorId,threadId)?.canManage)return null;
      return db.prepare(`SELECT id,account_id AS accountId,scope,expires_at AS expiresAt,accepted_at AS acceptedAt,approved_at AS approvedAt
        FROM human_thread_collaboration_invites WHERE thread_id=? AND state='pending' AND expires_at>? ORDER BY created_at`).all(threadId,now);
    },
    leave(i:{actorId:string;threadId:string;version:number;now:number;fence:Fence}) {
      return inTransaction(db,()=>{
        if(!i.fence())return {kind:'changed' as const};
        const a=access(i.actorId,i.threadId);
        if(!a||!a.canRead||a.stewardId===i.actorId)return {kind:'denied' as const};
        if(a.version!==i.version)return {kind:'changed' as const};
        const updated=db.prepare('UPDATE human_thread_collaborators SET revoked_at=? WHERE thread_id=? AND account_id=? AND revoked_at IS NULL').run(i.now,i.threadId,i.actorId);
        if(!updated.changes)return {kind:'denied' as const};
        db.prepare("UPDATE human_thread_collaboration_invites SET state='revoked' WHERE thread_id=? AND account_id=? AND state='pending'").run(i.threadId,i.actorId);
        audit(i.threadId,i.actorId,'leave',i.actorId,i.now);bump(i.threadId);return {kind:'ok' as const};
      });
    },
    manage(i:{actorId:string;threadId:string;version:number;action:'revoke'|'transfer'|'archive';accountId?:string;archived?:boolean;now:number;fence:Fence}) {
      return inTransaction(db,()=>{
        const c=check(i.actorId,i.threadId,i.version,i.fence,i.action==='archive');if(c.kind!=='ok')return c;
        const a=access(i.actorId,i.threadId)!;
        if(i.action==='revoke') {
          if(!i.accountId||i.accountId===a.stewardId)return {kind:'invalid' as const};
          db.prepare('UPDATE human_thread_collaborators SET revoked_at=? WHERE thread_id=? AND account_id=? AND revoked_at IS NULL').run(i.now,i.threadId,i.accountId);
          db.prepare("UPDATE human_thread_collaboration_invites SET state='revoked' WHERE thread_id=? AND account_id=? AND state='pending'").run(i.threadId,i.accountId);
        } else if(i.action==='transfer') {
          if(!roleAllows(i.actorId,a.teamId,'team.manage')||!i.accountId||!memberships.resolve(i.accountId,a.teamId))return {kind:'denied' as const};
          db.prepare('UPDATE human_thread_collaboration SET steward_id=? WHERE thread_id=?').run(i.accountId,i.threadId);
        } else {
          if(typeof i.archived!=='boolean')return {kind:'invalid' as const};
          db.prepare('UPDATE human_thread_collaboration SET archived=? WHERE thread_id=?').run(Number(i.archived),i.threadId);
        }
        audit(i.threadId,i.actorId,i.action,i.accountId??null,i.now);bump(i.threadId);return {kind:'ok' as const};
      });
    },
    pending(accountId:string,now:number) {
      if(!enabled(accountId))return [];
      return db.prepare(`SELECT id,team_id AS teamId,scope,expires_at AS expiresAt,state AS status FROM human_thread_collaboration_invites
        WHERE account_id=? AND state='pending' AND expires_at>? ORDER BY created_at`).all(accountId,now);
    },
    shared(accountId:string) {
      if(!enabled(accountId))return [];
      const rows=db.prepare(`SELECT c.thread_id AS threadId,c.team_id AS teamId,CASE WHEN c.steward_id=? THEN 'write' ELSE g.scope END AS scope
        FROM human_thread_collaboration c LEFT JOIN human_thread_collaborators g ON g.thread_id=c.thread_id AND g.account_id=? AND g.revoked_at IS NULL
        WHERE c.steward_id=? OR g.account_id IS NOT NULL ORDER BY c.thread_id LIMIT 1000`).all(accountId,accountId,accountId);
      return rows.filter(r=>access(accountId,String(r.threadId))?.canRead).map(r=>({threadId:String(r.threadId),teamId:String(r.teamId),scope:r.scope as CollaborationScope}));
    },
    approvals(accountId:string,now:number) {
      if(!enabled(accountId))return [];
      return db.prepare(`SELECT id,team_id AS teamId,account_id AS accountId,scope,expires_at AS expiresAt,state AS status
        FROM human_thread_collaboration_invites WHERE state='pending' AND approved_at IS NULL AND expires_at>? ORDER BY created_at`).all(now)
        .filter(r=>roleAllows(accountId,String(r.teamId),'team.invite'));
    },
    decision(accountId:string,inviteId:string,which:'invites'|'approvals',now:number) {
      if(!enabled(accountId))return null;
      const r=db.prepare('SELECT * FROM human_thread_collaboration_invites WHERE id=?').get(inviteId);
      if(!r)return null;
      const teamId=String(r.team_id);
      if(which==='invites' ? r.account_id!==accountId : !roleAllows(accountId,teamId,'team.invite'))return null;
      if(which==='approvals' && ((r.approver_id!==null && r.approver_id!==accountId) || (r.state==='rejected' && r.decision_actor_id!==accountId)))return null;
      const terminal=['declined','rejected','revoked','expired'].includes(String(r.state)) ? String(r.state) : null;
      const decision=terminal??(r.state==='pending' && Number(r.expires_at)<=now?'expired':which==='invites'?(r.accepted_at!==null?'accepted':'pending'):(r.approved_at!==null?'approved':'pending'));
      return {id:String(r.id),teamId,decision};
    },
    respond(i:{actorId:string;inviteId:string;threadId?:string;action:'accept'|'decline'|'approve'|'reject'|'revoke';now:number;fence:Fence}) {
      return inTransaction(db,()=>{
        if(!i.fence())return {kind:'changed' as const};
        const r=db.prepare('SELECT * FROM human_thread_collaboration_invites WHERE id=?').get(i.inviteId);
        if(!r||r.state!=='pending'||Number(r.expires_at)<=i.now||!enabled(i.actorId))return {kind:'denied' as const};
        const threadId=String(r.thread_id),teamId=String(r.team_id),target=String(r.account_id);
        if(i.threadId!==undefined&&i.threadId!==threadId)return {kind:'denied' as const};
        const a=access(i.actorId,threadId), collab=info(threadId);
        if(!valid(collab)||!collab||!!collab.archived||!enabled(target))return {kind:'changed' as const};
        if(db.prepare('SELECT 1 FROM team_memberships WHERE account_id=? AND team_id=? AND revoked_at IS NOT NULL AND revoked_at>=?').get(target,teamId,Number(r.created_at)))return {kind:'changed' as const};
        if(!access(String(r.inviter_id),threadId)?.canManage)return {kind:'changed' as const};
        if(i.action==='accept'||i.action==='decline') {
          if(i.actorId!==target)return {kind:'denied' as const};
        } else if(i.action==='revoke') {
          if(i.actorId!==r.inviter_id&&!a?.canManage)return {kind:'denied' as const};
          if(!memberships.resolve(i.actorId,teamId))return {kind:'denied' as const};
        } else if(!roleAllows(i.actorId,teamId,'team.invite')) return {kind:'denied' as const};
        if(i.action==='decline'||i.action==='reject'||i.action==='revoke') {
          db.prepare('UPDATE human_thread_collaboration_invites SET state=?,decision_actor_id=? WHERE id=?').run(i.action==='decline'?'declined':i.action==='reject'?'rejected':'revoked',i.actorId,i.inviteId);
        } else {
          if(i.action==='accept'&&r.approved_at!==null&&!roleAllows(String(r.approver_id??''),teamId,'team.invite'))return {kind:'changed' as const};
          if(i.action==='accept') {
            if(r.accepted_at!==null)return {kind:'changed' as const};
            db.prepare('UPDATE human_thread_collaboration_invites SET accepted_at=? WHERE id=?').run(i.now,i.inviteId);
          } else {
            if(r.approved_at!==null)return {kind:'changed' as const};
            db.prepare('UPDATE human_thread_collaboration_invites SET approved_at=?,approver_id=? WHERE id=?').run(i.now,i.actorId,i.inviteId);
          }
          if((i.action==='accept'||r.accepted_at!==null)&&(i.action==='approve'||r.approved_at!==null)) {
            const member=memberships.resolve(target,teamId)??memberships.grant(target,teamId,'member',i.now);
            if(!member)throw new Error('Unable to grant approved membership');
            db.prepare(`INSERT INTO human_thread_collaborators VALUES(?,?,?,NULL) ON CONFLICT(thread_id,account_id) DO UPDATE SET scope=excluded.scope,revoked_at=NULL`).run(threadId,target,String(r.scope));
            db.prepare("UPDATE human_thread_collaboration_invites SET state='completed' WHERE id=?").run(i.inviteId);
          }
        }
        audit(threadId,i.actorId,i.action,target,i.now);bump(threadId);
        const completed=db.prepare("SELECT 1 FROM human_thread_collaboration_invites WHERE id=? AND state='completed'").get(i.inviteId);
        return {kind:'ok' as const,...(i.action==='accept'&&completed?{threadId}:{}),...(i.action==='accept'&&!completed?{pendingApproval:true}: {})};
      });
    }
  };
}
export type ThreadCollaborationStore=ReturnType<typeof createSqliteThreadCollaboration>;
