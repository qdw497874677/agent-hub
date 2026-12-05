import type { DatabaseSync } from 'node:sqlite';
import type { Role } from '@agent-hub/domain';

export interface TeamMembership {
  readonly accountId: string;
  readonly teamId: string;
  readonly role: Role;
}

export interface TeamMemberships {
  resolve(accountId: string, teamId: string): TeamMembership | null;
  listByAccount(accountId: string): TeamMembership[];
  grant(accountId: string, teamId: string, role: Role, at: number): TeamMembership | null;
  revoke(accountId: string, teamId: string, at: number): boolean;
}

/** Additive membership storage. Mutation authorization is the caller's responsibility. */
export function createTeamMemberships(db: DatabaseSync): TeamMemberships {
  db.exec(`
    CREATE TABLE IF NOT EXISTS team_memberships (
      account_id TEXT NOT NULL REFERENCES users(id),
      team_id TEXT NOT NULL REFERENCES teams(id),
      role TEXT NOT NULL,
      granted_at INTEGER NOT NULL,
      revoked_at INTEGER,
      PRIMARY KEY (account_id, team_id)
    );
    CREATE INDEX IF NOT EXISTS team_memberships_by_team ON team_memberships(team_id);
  `);

  // The legacy role is authoritative only for the user's current legacy team.
  // A tombstone suppresses that fallback; reads never materialize legacy rows.
  const active = `
    SELECT u.id AS account_id, t.id AS team_id,
           CASE WHEN u.team_id = t.id THEN u.role ELSE m.role END AS role
      FROM users u
      JOIN teams t ON t.id = u.team_id OR EXISTS (
        SELECT 1 FROM team_memberships x WHERE x.account_id = u.id AND x.team_id = t.id
      )
      LEFT JOIN team_memberships m ON m.account_id = u.id AND m.team_id = t.id
     WHERE u.id = ? AND u.disabled_at IS NULL AND u.deleted_at IS NULL
       AND (m.account_id IS NULL OR m.revoked_at IS NULL)
       AND (u.team_id = t.id OR m.account_id IS NOT NULL)
  `;
  const validRole = `
    (membership.role IN ('owner', 'admin', 'member', 'viewer') OR
      (substr(membership.role, 1, 7) = 'custom:' AND EXISTS (
        SELECT 1 FROM team_roles r WHERE r.id = substr(membership.role, 8) AND r.team_id = membership.team_id
      )))
  `;
  const resolve = db.prepare(`SELECT * FROM (${active}) membership WHERE membership.team_id = ? AND ${validRole}`);
  const list = db.prepare(`SELECT * FROM (${active}) membership WHERE ${validRole} ORDER BY membership.team_id`);
  const eligible = db.prepare(`
    SELECT 1 FROM users u JOIN teams t ON t.id = ?
     WHERE u.id = ? AND u.disabled_at IS NULL AND u.deleted_at IS NULL
       AND (? IN ('owner', 'admin', 'member', 'viewer') OR
         (substr(?, 1, 7) = 'custom:' AND EXISTS (
           SELECT 1 FROM team_roles r WHERE r.id = substr(?, 8) AND r.team_id = t.id
         )))
  `);
  const grant = db.prepare(`
    INSERT INTO team_memberships (account_id, team_id, role, granted_at, revoked_at)
    SELECT u.id, t.id, ?, ?, NULL FROM users u JOIN teams t ON t.id = ?
     WHERE u.id = ? AND u.disabled_at IS NULL AND u.deleted_at IS NULL
       AND (u.team_id IS NULL OR u.team_id <> t.id OR EXISTS (
         SELECT 1 FROM team_memberships existing WHERE existing.account_id = u.id AND existing.team_id = t.id
       ))
       AND (? IN ('owner', 'admin', 'member', 'viewer') OR
         (substr(?, 1, 7) = 'custom:' AND EXISTS (
           SELECT 1 FROM team_roles r WHERE r.id = substr(?, 8) AND r.team_id = t.id
         )))
    ON CONFLICT(account_id, team_id) DO UPDATE SET
      role = excluded.role, granted_at = excluded.granted_at, revoked_at = NULL
    WHERE team_memberships.revoked_at IS NOT NULL
    RETURNING account_id
  `);
  const revoke = db.prepare(`
    INSERT INTO team_memberships (account_id, team_id, role, granted_at, revoked_at)
    SELECT u.id, t.id, COALESCE(m.role, u.role), ?, ?
      FROM users u JOIN teams t ON t.id = ?
      LEFT JOIN team_memberships m ON m.account_id = u.id AND m.team_id = t.id
     WHERE u.id = ? AND (u.team_id = t.id OR m.account_id IS NOT NULL)
       AND (m.account_id IS NULL OR m.revoked_at IS NULL)
    ON CONFLICT(account_id, team_id) DO UPDATE SET revoked_at = excluded.revoked_at
    RETURNING account_id
  `);
  type Row = { account_id: string; team_id: string; role: Role };
  const map = (row: Row): TeamMembership => ({ accountId: row.account_id, teamId: row.team_id, role: row.role });
  const find = (accountId: string, teamId: string): TeamMembership | null => {
    const row = resolve.get(accountId, teamId) as Row | undefined;
    return row ? map(row) : null;
  };

  return {
    resolve(accountId, teamId) { return find(accountId, teamId); },
    listByAccount(accountId) { return (list.all(accountId) as Row[]).map(map); },
    grant(accountId, teamId, role, at) {
      if (!eligible.get(teamId, accountId, role, role, role)) return null;
      // Accepting another invitation must not alter an existing member's role.
      const current = find(accountId, teamId);
      if (current) return current;
      grant.get(role, at, teamId, accountId, role, role, role);
      return find(accountId, teamId);
    },
    revoke(accountId, teamId, at) { return revoke.get(at, at, teamId, accountId) !== undefined; }
  };
}
