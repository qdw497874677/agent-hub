import { summarizeChecks, summarizeReview, type BotPrChecks, type BotPrReview, type BotPrState } from '@agent-hub/domain';

/**
 * Bot v2 用的 GitHub REST（团队 token，ADR 0027 D3）：PR 状态 + checks + review、按仓库列 PR / issue、发评论。
 * base 默认 https://api.github.com，HUB_GITHUB_API 可改（e2e 用假服务）。报错不回显 token。
 */
export interface BotPrSnapshot {
  readonly number: number; readonly url: string; readonly title: string | null; readonly state: BotPrState;
  readonly headSha: string | null; readonly checks: BotPrChecks; readonly review: BotPrReview;
  readonly author: string | null; readonly createdAt: number; readonly updatedAt: number; readonly mergedAt: number | null; readonly closedAt: number | null; readonly body: string;
}
export interface BotIssueSnapshot { readonly number: number; readonly url: string; readonly title: string; readonly body: string; readonly author: string | null; readonly createdAt: number }
export interface BotGithub {
  pr(token: string, repo: string, n: number): Promise<BotPrSnapshot | null>;
  /** 最近更新的 PR（含已关），带 checks / review 由调用方按需再查。 */
  recentPulls(token: string, repo: string): Promise<BotPrSnapshot[] | null>;
  checksOf(token: string, repo: string, sha: string): Promise<BotPrChecks>;
  recentIssues(token: string, repo: string): Promise<BotIssueSnapshot[] | null>;
  comment(token: string, repo: string, n: number, body: string): Promise<{ ok: true; url: string } | { ok: false; reason: string }>;
}

type Json = Record<string, unknown>;
const time = (v: unknown) => (typeof v === 'string' ? Date.parse(v) || 0 : 0);

export function createBotGithub(options: { base?: string; fetch?: typeof fetch; timeoutMs?: number } = {}): BotGithub {
  const base = (options.base ?? 'https://api.github.com').replace(/\/+$/, '');
  const doFetch = options.fetch ?? fetch;
  async function req(token: string, method: string, path: string, body?: unknown): Promise<{ ok: true; json: unknown } | { ok: false; reason: string }> {
    try {
      const res = await doFetch(`${base}${path}`, {
        method, headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'content-type': 'application/json', 'user-agent': 'agent-hub-bots' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(options.timeoutMs ?? 20_000)
      });
      const text = await res.text();
      let json: unknown = {};
      try { json = JSON.parse(text); } catch { json = {}; }
      if (!res.ok) return { ok: false, reason: `GitHub ${res.status}${typeof (json as Json).message === 'string' ? `：${String((json as Json).message)}` : ''}`.slice(0, 200).replaceAll(token, '***') };
      return { ok: true, json };
    } catch (e) {
      return { ok: false, reason: `连不上 GitHub：${e instanceof Error ? e.message : String(e)}`.slice(0, 200) };
    }
  }
  const toPr = (j: Json): Omit<BotPrSnapshot, 'checks' | 'review'> => {
    const merged = j.merged_at ? time(j.merged_at) : null;
    const head = j.head as { sha?: string } | undefined;
    return {
      number: Number(j.number), url: String(j.html_url ?? ''), title: typeof j.title === 'string' ? j.title : null,
      state: merged ? 'merged' : j.state === 'closed' ? 'closed' : j.draft === true ? 'draft' : 'open',
      headSha: head?.sha ?? null, author: (j.user as { login?: string } | undefined)?.login ?? null,
      createdAt: time(j.created_at), updatedAt: time(j.updated_at), mergedAt: merged, closedAt: j.closed_at ? time(j.closed_at) : null, body: typeof j.body === 'string' ? j.body : ''
    };
  };
  async function checksOf(token: string, repo: string, sha: string): Promise<BotPrChecks> {
    const [runs, status] = await Promise.all([req(token, 'GET', `/repos/${repo}/commits/${sha}/check-runs?per_page=100`), req(token, 'GET', `/repos/${repo}/commits/${sha}/status`)]);
    const r = runs.ok && Array.isArray((runs.json as Json).check_runs) ? (runs.json as { check_runs: { status?: string; conclusion?: string }[] }).check_runs : [];
    const s = status.ok && Array.isArray((status.json as Json).statuses) ? (status.json as { statuses: { state?: string }[] }).statuses : [];
    return summarizeChecks(r, s);
  }
  return {
    async pr(token, repo, n) {
      const got = await req(token, 'GET', `/repos/${repo}/pulls/${n}`);
      if (!got.ok) return null;
      const j = got.json as Json;
      const pr = toPr(j);
      const reviews = await req(token, 'GET', `/repos/${repo}/pulls/${n}/reviews?per_page=100`);
      const requested = Array.isArray(j.requested_reviewers) ? (j.requested_reviewers as unknown[]).length + (Array.isArray(j.requested_teams) ? (j.requested_teams as unknown[]).length : 0) : 0;
      const review = summarizeReview(reviews.ok && Array.isArray(reviews.json) ? reviews.json as { user?: { login?: string }; state?: string }[] : [], requested);
      const checks = pr.headSha && (pr.state === 'open' || pr.state === 'draft') ? await checksOf(token, repo, pr.headSha) : null;
      return { ...pr, checks, review };
    },
    async recentPulls(token, repo) {
      const got = await req(token, 'GET', `/repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=30`);
      if (!got.ok || !Array.isArray(got.json)) return null;
      return (got.json as Json[]).map((j) => ({ ...toPr(j), checks: null, review: null }));
    },
    checksOf,
    async recentIssues(token, repo) {
      const got = await req(token, 'GET', `/repos/${repo}/issues?state=all&sort=created&direction=desc&per_page=30`);
      if (!got.ok || !Array.isArray(got.json)) return null;
      return (got.json as Json[]).filter((j) => !j.pull_request).map((j) => ({
        number: Number(j.number), url: String(j.html_url ?? ''), title: String(j.title ?? ''), body: typeof j.body === 'string' ? j.body : '',
        author: (j.user as { login?: string } | undefined)?.login ?? null, createdAt: time(j.created_at)
      }));
    },
    async comment(token, repo, n, body) {
      const got = await req(token, 'POST', `/repos/${repo}/issues/${n}/comments`, { body });
      return got.ok ? { ok: true, url: String((got.json as Json).html_url ?? '') } : got;
    }
  };
}
