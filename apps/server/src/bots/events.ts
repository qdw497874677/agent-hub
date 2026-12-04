import {
  BOT_EVENT_CONNECTOR, eventMatches, GITHUB_EVENT_LABEL, untrusted,
  type BotEventFact, type BotEventRule, type ConnectorBinding, type GithubEventKind, type InboundContext, type InboundSource
} from '@agent-hub/domain';
import type { BotAutomationsStore } from '@agent-hub/storage-sqlite';
import type { BotGithub } from './github.ts';

const MIN = 60_000;
/** 每个仓库一次最多查几个开着的 PR 的检查。 */
const CI_PRS_PER_POLL = 10;

export interface BotEventSourceDeps {
  readonly github: BotGithub;
  /** 绑定所在 Bot 的团队 token（家所在项目 → 团队）。只在内存里用。 */
  readonly tokenFor: (binding: ConnectorBinding) => Promise<string | null>;
  readonly cursors: Pick<BotAutomationsStore, 'cursor' | 'setCursor' | 'pruneCursors'>;
  readonly everyMs?: number;
  readonly intervalMs?: number;
  readonly log?: (line: string) => void;
}
interface Fired { readonly kind: GithubEventKind; readonly repo: string; readonly number: number; readonly key: string; readonly title: string; readonly body: string; readonly url: string; readonly author: string | null }

const githubRules = (b: ConnectorBinding) => (Array.isArray(b.params.on) ? (b.params.on as BotEventRule[]) : []).filter((r): r is Extract<BotEventRule, { source: 'github' }> => r.source === 'github');

/**
 * 一次轮询（导出给测试）：按规则里的仓库看最近的 PR / issue / 检查，跟上次的游标比出事件。
 * 第一次只记基线不触发；同一件事 externalId 固定（gh:<repo>#<n>:<事件>:<sha 或时间>），重复轮询不会再跑。
 */
export async function botEventPoll(ctx: InboundContext, deps: BotEventSourceDeps, b: ConnectorBinding): Promise<number> {
  const rules = githubRules(b);
  if (rules.length === 0) return 0;
  const token = await deps.tokenFor(b);
  if (!token) throw new Error('团队还没配 GitHub token');
  const at = ctx.now();
  const want = new Set(rules.map((r) => r.event));
  const repos = [...new Set(rules.flatMap((r) => r.in.map((x) => x.toLowerCase())))];
  let fired = 0;
  for (const repo of repos) {
    const sinceKey = `since:${repo}`;
    const sinceRaw = deps.cursors.cursor(b.id, sinceKey);
    const first = sinceRaw === null;
    const since = first ? at : Number(sinceRaw);
    const events: Fired[] = [];
    const needPulls = ['pr_opened', 'pr_merged', 'pr_closed', 'ci_failed', 'ci_passed'].some((k) => want.has(k as GithubEventKind));
    const pulls = needPulls ? await deps.github.recentPulls(token, repo) : [];
    if (pulls === null) throw new Error(`读不到 ${repo} 的 PR`);
    for (const p of pulls) {
      const base = { repo, number: p.number, title: p.title ?? `#${p.number}`, body: p.body, url: p.url, author: p.author };
      if (!first && p.createdAt > since) events.push({ ...base, kind: 'pr_opened', key: `gh:${repo}#${p.number}:pr_opened:${p.createdAt}` });
      if (!first && p.mergedAt && p.mergedAt > since) events.push({ ...base, kind: 'pr_merged', key: `gh:${repo}#${p.number}:pr_merged:${p.mergedAt}` });
      else if (!first && p.state === 'closed' && p.closedAt && p.closedAt > since) events.push({ ...base, kind: 'pr_closed', key: `gh:${repo}#${p.number}:pr_closed:${p.closedAt}` });
    }
    if (want.has('ci_failed') || want.has('ci_passed')) {
      for (const p of pulls.filter((x) => (x.state === 'open' || x.state === 'draft') && x.headSha).slice(0, CI_PRS_PER_POLL)) {
        const checks = await deps.github.checksOf(token, repo, p.headSha!);
        const key = `ci:${repo}#${p.number}`;
        const prev = deps.cursors.cursor(b.id, key);
        const value = `${p.headSha}:${checks ?? 'none'}`;
        deps.cursors.setCursor(b.id, key, value, at);
        // 基线（第一次见这个 PR 且它不是新开的）不触发；同一个 sha 同一个结论只触发一次。
        if (prev === value || (prev === null && (first || p.createdAt <= since))) continue;
        if (checks !== 'failing' && checks !== 'passing') continue;
        const kind: GithubEventKind = checks === 'failing' ? 'ci_failed' : 'ci_passed';
        events.push({ repo, number: p.number, title: p.title ?? `#${p.number}`, body: p.body, url: p.url, author: p.author, kind, key: `gh:${repo}#${p.number}:${kind}:${p.headSha}` });
      }
    }
    if (want.has('issue_opened') && !first) {
      const issues = await deps.github.recentIssues(token, repo);
      for (const i of issues ?? []) if (i.createdAt > since) events.push({ kind: 'issue_opened', repo, number: i.number, key: `gh:${repo}#${i.number}:issue_opened:${i.createdAt}`, title: i.title, body: i.body, url: i.url, author: i.author });
    }
    // 游标往回留一分钟重叠：GitHub 的时间戳和本机时钟有偏差；重复的靠 externalId 去重。
    deps.cursors.setCursor(b.id, sinceKey, String(first ? at : Math.max(since, at - MIN)), at);
    for (const e of events) {
      if (!want.has(e.kind)) continue;
      const fact: BotEventFact = { source: 'github', event: e.kind, place: repo, text: `${e.title}\n${e.body}`, from: e.author };
      if (!rules.some((r) => eventMatches(r, fact))) continue;
      if (await ctx.seen(b.id, e.key)) continue;
      const head = `${GITHUB_EVENT_LABEL[e.kind]}：${e.repo}#${e.number} ${e.title}${e.author ? `（@${e.author}）` : ''}`;
      await ctx.emit(b.id, { kind: 'event', externalId: e.key, title: head.slice(0, 120), url: e.url, text: untrusted(`${head}\n\n${e.body}`.slice(0, 6000)), ...(e.author ? { author: { name: e.author, externalId: e.author } } : {}) });
      fired++;
    }
  }
  deps.cursors.pruneCursors(b.id, at - 30 * 24 * 60 * MIN);
  return fired;
}

/** bot-event 源：GitHub 事件靠轮询（约 2 分钟一次）；webhook 由路由直接 emit。推送型：忙时排队不丢。 */
export function createBotEventSource(deps: BotEventSourceDeps): InboundSource {
  const every = deps.everyMs ?? 2 * MIN;
  const tick = async (ctx: InboundContext) => {
    const now = ctx.now();
    for (const b of await ctx.bindings()) {
      if (!b.enabled || b.pausedReason || githubRules(b).length === 0) continue;
      if (b.nextRunAt === null) { if (await ctx.advance(b.id, null, now + every)) await botEventPoll(ctx, deps, b).catch(() => undefined); continue; }
      if (now < b.nextRunAt) continue;
      if (!(await ctx.advance(b.id, b.nextRunAt, now + every))) continue;
      await botEventPoll(ctx, deps, b).catch(async (e) => {
        const reason = String(e?.message ?? e).slice(0, 200);
        deps.log?.(`[bot-event] ${b.id} 轮询失败：${reason}`);
        await ctx.skip(b.id, { externalId: `error:${Math.floor(now / (60 * MIN))}` }, `GitHub 轮询失败：${reason}`).catch(() => undefined);
      });
    }
  };
  return {
    id: BOT_EVENT_CONNECTOR,
    label: 'Bot 事件',
    kinds: ['event', 'once'],
    delivery: 'push',
    validate: () => null,
    describe: (b) => (Array.isArray(b.params.on) ? `${(b.params.on as unknown[]).length} 条事件规则` : '事件'),
    periodMs: () => 60 * MIN,
    start(ctx) {
      let busy = false;
      const run = () => {
        if (busy) return;
        busy = true;
        tick(ctx).catch((e) => deps.log?.(`[bot-event] tick 失败：${String(e)}`)).finally(() => { busy = false; });
      };
      const handle = setInterval(run, deps.intervalMs ?? 15_000);
      handle.unref?.();
      run();
      return { stop: () => clearInterval(handle) };
    }
  };
}
