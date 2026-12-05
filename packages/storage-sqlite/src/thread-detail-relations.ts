import type { DatabaseSync } from 'node:sqlite';

export type ThreadDetailImmediateRelations = {
  parentIds: string[]; forkChildIds: string[]; sideChildIds: string[];
  agentChildIds: string[]; transferIds: string[];
};

/** Install once during startup, after the corresponding tables have been initialized. */
export function createSqliteThreadDetailRelations(db: DatabaseSync) {
  db.exec(`CREATE INDEX IF NOT EXISTS thread_detail_forks ON sessions(origin_session, origin_kind);
    CREATE INDEX IF NOT EXISTS thread_detail_sides ON sessions(parent_session_id, kind);
    CREATE INDEX IF NOT EXISTS thread_detail_spawns ON agent_spawns(spawner_session_id);
    CREATE INDEX IF NOT EXISTS thread_detail_handoffs ON agent_handoff(source_id);`);
  const limit = 1000;
  const list = (sql: string, id: string): string[] | null => {
    const rows = db.prepare(sql).all(id, limit + 1) as { id: string }[];
    return rows.length > limit ? null : rows.map(r => r.id);
  };
  const handoffs = (sql: string, id: string): string[] | null => {
    const rows = db.prepare(sql).all(id, limit + 1) as { id: string; first_request_key: string | null; first_hash: string | null; first_seq: number | null; first_delivery_id: string | null; type: string | null; journal_payload: string | null; kind: string | null; delivery_payload: string | null; state: string | null; attempt: number | null }[];
    if (rows.length > limit) return null;
    const small = (s: unknown): s is string => typeof s === 'string' && !!s.trim() && Buffer.byteLength(s) <= 512;
    return rows.flatMap(r => {
      if (!small(r.first_request_key) || !small(r.first_hash) || r.first_seq !== 1 || !small(r.first_delivery_id) || r.type !== 'prompt' || r.kind !== 'prompt' || !['queued','sending','delivered','undelivered','cancelled','held'].includes(r.state ?? '') || !Number.isSafeInteger(r.attempt) || (r.attempt ?? -1) < 0) return [];
      try {
        const event = JSON.parse(r.journal_payload ?? 'null');
        const payload = JSON.parse(r.delivery_payload ?? 'null');
        return event?.kind === 'prompt' && typeof event.text === 'string' && event.promptActor === 'account' && small(event.clientMessageId) && typeof payload?.text === 'string' && Array.isArray(payload.parts) && payload.parts.length === 0 ? [r.id] : [];
      } catch { return []; }
    });
  };
  const handoffSelect = `SELECT OTHER AS id,h.first_request_key,h.first_hash,h.first_seq,h.first_delivery_id,j.type,
    CASE WHEN length(CAST(j.payload AS BLOB)) <= 262144 THEN j.payload END AS journal_payload,
    d.kind,CASE WHEN length(CAST(d.payload AS BLOB)) <= 262144 THEN d.payload END AS delivery_payload,d.state,d.attempt
    FROM agent_handoff h LEFT JOIN journal j ON j.session_id=h.target_id AND j.seq=h.first_seq
    LEFT JOIN message_delivery d ON d.id=h.first_delivery_id AND d.session_id=h.target_id AND d.seq=h.first_seq
    WHERE FILTER ORDER BY OTHER LIMIT ?`;
  return { immediate(id: string): ThreadDetailImmediateRelations | null {
    const parents = list('SELECT spawner_session_id AS id FROM agent_spawns WHERE session_id=? LIMIT ?', id);
    const delegationParents = list('SELECT coordinator_session_id AS id FROM workspace_delegation WHERE execution_session_id=? LIMIT ?', id);
    const forks = list("SELECT id FROM sessions WHERE origin_session=? AND origin_kind='fork' ORDER BY id LIMIT ?", id);
    const sides = list("SELECT id FROM sessions WHERE parent_session_id=? AND kind='side' ORDER BY id LIMIT ?", id);
    const spawns = list('SELECT session_id AS id FROM agent_spawns WHERE spawner_session_id=? ORDER BY session_id LIMIT ?', id);
    const delegations = list('SELECT execution_session_id AS id FROM workspace_delegation WHERE coordinator_session_id=? ORDER BY execution_session_id LIMIT ?', id);
    const incoming = handoffs(handoffSelect.replaceAll('OTHER','h.source_id').replace('FILTER','h.target_id=?'), id);
    const outgoing = handoffs(handoffSelect.replaceAll('OTHER','h.target_id').replace('FILTER','h.source_id=?'), id);
    if (!parents || !delegationParents || !forks || !sides || !spawns || !delegations || !incoming || !outgoing) return null;
    const unique = (ids: string[]) => [...new Set(ids)];
    return { parentIds: unique([...parents,...delegationParents]), forkChildIds: forks, sideChildIds: sides, agentChildIds: unique([...spawns,...delegations]), transferIds: unique([...incoming,...outgoing]) };
  }};
}
