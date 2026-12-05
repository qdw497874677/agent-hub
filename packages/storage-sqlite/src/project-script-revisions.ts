import type { DatabaseSync } from 'node:sqlite';

/** Tracks all checks writers, including older project APIs, without ABA. */
export function createProjectScriptRevisions(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS project_script_revision (project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, revision INTEGER NOT NULL);
    INSERT OR IGNORE INTO project_script_revision SELECT id, 1 FROM projects;
    CREATE TRIGGER IF NOT EXISTS project_script_revision_insert AFTER INSERT ON projects BEGIN
      INSERT OR IGNORE INTO project_script_revision VALUES (NEW.id, 1);
    END;
    CREATE TRIGGER IF NOT EXISTS project_script_revision_update AFTER UPDATE OF checks ON projects WHEN OLD.checks IS NOT NEW.checks BEGIN
      INSERT INTO project_script_revision VALUES (NEW.id, 2) ON CONFLICT(project_id) DO UPDATE SET revision=revision+1;
    END;`);
  const get=(projectId:string)=>Number(db.prepare('SELECT revision FROM project_script_revision WHERE project_id=?').get(projectId)?.revision ?? 0);
  const compareAndSet=(projectId:string,revision:number,checks:readonly string[])=> {
    const changed=db.prepare('UPDATE projects SET checks=? WHERE id=? AND EXISTS (SELECT 1 FROM project_script_revision WHERE project_id=? AND revision=?)').run(JSON.stringify(checks),projectId,projectId,revision);
    return Number(changed.changes)===1?get(projectId):null;
  };
  return {get,compareAndSet};
}
