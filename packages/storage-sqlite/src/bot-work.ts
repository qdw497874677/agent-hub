import type { DatabaseSync } from 'node:sqlite';

/** Pure read adapter: construction and every query leave schema and data untouched. */
export function createSqliteBotWork(db: DatabaseSync) {
  const sessions = db.prepare(`SELECT s.id FROM sessions s
    LEFT JOIN tasks t ON t.id=s.task_id
    JOIN projects p ON p.id=CASE WHEN s.task_id IS NOT NULL THEN t.project_id ELSE s.origin_project_id END
    WHERE s.bot_id=? AND p.id=? AND p.deleted_at IS NULL AND
      ((s.task_id IS NOT NULL AND t.id IS NOT NULL AND (s.origin_project_id IS NULL OR s.origin_project_id=t.project_id))
       OR (s.task_id IS NULL AND s.origin_project_id IS NOT NULL))
    ORDER BY s.updated_at DESC,s.id DESC LIMIT 500`);
  const latest = db.prepare(`SELECT id,seq,state,created_at,updated_at FROM message_delivery
    WHERE session_id=? AND kind='prompt' ORDER BY created_at DESC,seq DESC,id DESC LIMIT 1`);
  const groups = db.prepare(`SELECT DISTINCT gs.group_id, g.project_id FROM agent_group_sessions gs
    LEFT JOIN agent_groups g ON g.id=gs.group_id WHERE gs.session_id=?
    ORDER BY CASE WHEN g.project_id IS NULL OR g.project_id<>? THEN 0 ELSE 1 END,gs.group_id LIMIT 2`);
  const artifacts = db.prepare(`SELECT id,label FROM artifacts WHERE session_id=? AND task_id=? ORDER BY created_at DESC,id DESC LIMIT 3`);
  const projectSessions = db.prepare(`SELECT s.id,s.bot_id FROM sessions s
    LEFT JOIN tasks t ON t.id=s.task_id
    JOIN projects p ON p.id=CASE WHEN s.task_id IS NOT NULL THEN t.project_id ELSE s.origin_project_id END
    JOIN bot_grants bg ON bg.bot_id=s.bot_id AND bg.project_id=p.id
    JOIN bots b ON b.id=bg.bot_id AND b.team_id=COALESCE(p.team_id,'team_legacy')
    WHERE p.id=? AND p.deleted_at IS NULL AND
      ((s.task_id IS NOT NULL AND t.id IS NOT NULL AND (s.origin_project_id IS NULL OR s.origin_project_id=t.project_id))
       OR (s.task_id IS NULL AND s.origin_project_id IS NOT NULL))
    ORDER BY s.updated_at DESC,s.id DESC LIMIT 500`);
  const spawnPending = db.prepare(`SELECT 1 FROM agent_messages WHERE project_id=? AND from_session_id=?
    AND status='awaiting_approval' AND ((kind='ask' AND deadline_at>?) OR (kind<>'ask' AND (deadline_at IS NULL OR deadline_at>?))) LIMIT 1`);
  // Only approval metadata is selected. A later event for the same ID wins, including a repeated request.
  const runtimePending = db.prepare(`SELECT 1 FROM journal j WHERE j.session_id=? AND j.type='approval'
    AND json_valid(j.payload) AND json_extract(j.payload,'$.kind')='approval'
    AND json_extract(j.payload,'$.phase')='request' AND json_type(j.payload,'$.id')='text'
    AND length(json_extract(j.payload,'$.id'))>0
    AND (json_type(j.payload,'$.expiresAt') IS NULL OR
         (json_type(j.payload,'$.expiresAt') IN ('integer','real') AND json_extract(j.payload,'$.expiresAt')>?))
    AND NOT EXISTS (SELECT 1 FROM journal n WHERE n.session_id=j.session_id AND n.type='approval' AND n.seq>j.seq
      AND json_valid(n.payload) AND json_extract(n.payload,'$.kind')='approval'
      AND json_extract(n.payload,'$.id')=json_extract(j.payload,'$.id')) LIMIT 1`);
  return {
    sessions(projectId:string, botId:string): string[] {
      return (sessions.all(botId,projectId) as {id:string}[]).map(row=>row.id);
    },
    latest(sessionId:string): {id:string;seq:number;state:string;createdAt:number;updatedAt:number}|null {
      const row = latest.get(sessionId) as {id:string;seq:number;state:string;created_at:number;updated_at:number}|undefined;
      return row ? {id:row.id,seq:row.seq,state:row.state,createdAt:row.created_at,updatedAt:row.updated_at} : null;
    },
    groups(sessionId:string,projectId:string): {groupId:string;projectId:string|null}[] {
      return (groups.all(sessionId,projectId) as {group_id:string;project_id:string|null}[]).map(r=>({groupId:r.group_id,projectId:r.project_id}));
    },
    artifacts(sessionId:string,taskId:string): {id:string;label:string}[] {
      return (artifacts.all(sessionId,taskId) as {id:string;label:string}[]).map(r=>({id:r.id,label:r.label}));
    },
    projectSessions(projectId:string): {id:string;botId:string}[] {
      return (projectSessions.all(projectId) as {id:string;bot_id:string}[]).map(r=>({id:r.id,botId:r.bot_id}));
    },
    spawnPending(projectId:string,sessionId:string,at:number): boolean { return !!spawnPending.get(projectId,sessionId,at,at); },
    runtimePending(sessionId:string,at:number): boolean { return !!runtimePending.get(sessionId,at); }
  };
}
