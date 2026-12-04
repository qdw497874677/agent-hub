import { createHash } from 'node:crypto';

export interface ThreadHistoryRecipient {
  projectId: string;
  workerId: string;
  sourceAgentId: string;
  sourceModel: string;
  targetAgentId: string;
  targetModel: string;
}
type Rule = ThreadHistoryRecipient & { revision: string };
const fields = ['projectId', 'workerId', 'sourceAgentId', 'sourceModel', 'targetAgentId', 'targetModel'] as const;
const keys = new Set<string>([...fields, 'revision']);
const valid = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= limit && value.trim() === value && !/[\x00-\x1f\x7f*]/u.test(value);
const tuple = (r: ThreadHistoryRecipient) => JSON.stringify(fields.map(f => r[f]));

/**
 * Exact, operator-configured maximum disclosure scope. An allowlisted
 * recipient still needs fresh project, source-session and provider authority
 * and the person's consent; this map alone never authorizes any send.
 */
export function threadHistoryPolicy(raw: string | undefined): (recipient: ThreadHistoryRecipient) => string | null {
  if (!raw || Buffer.byteLength(raw) > 64 * 1024) return () => null;
  const allowed = new Map<string, string>();
  try {
    const values: unknown = JSON.parse(raw);
    if (!Array.isArray(values) || values.length > 128) return () => null;
    for (const item of values) {
      if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some(k => !keys.has(k))) return () => null;
      const rule = item as Partial<Rule>;
      if (!fields.every(k => valid(rule[k], k.endsWith('Model') ? 512 : 128)) || !valid(rule.revision, 128)) return () => null;
      const key = tuple(rule as Rule);
      if (allowed.has(key)) return () => null;
      allowed.set(key, createHash('sha256').update(JSON.stringify([key, rule.revision])).digest('hex'));
    }
  } catch { return () => null; }
  return recipient => allowed.get(tuple(recipient)) ?? null;
}
