import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ConnectorBinding, InboundContext, InboundEvent } from '@agent-hub/domain';
import { botEventPoll } from './events.ts';
import type { BotGithub, BotPrSnapshot } from './github.ts';

const pr = (n: number, over: Partial<BotPrSnapshot> = {}): BotPrSnapshot => ({
  number: n, url: `https://github.com/acme/web/pull/${n}`, title: `PR ${n}`, state: 'open', headSha: `sha${n}`, checks: null, review: null,
  author: 'alice', createdAt: 1_000, updatedAt: 1_000, mergedAt: null, closedAt: null, body: 'fix login', ...over
});

test('bot-event：第一次只记基线；之后 PR 开 / 合并 / CI 失败各触发一次，过滤生效', async () => {
  let pulls: BotPrSnapshot[] = [pr(1)];
  const checks = new Map<string, 'failing' | 'passing' | 'pending'>([['sha1', 'pending']]);
  const github = {
    recentPulls: async () => pulls, checksOf: async (_t: string, _r: string, sha: string) => checks.get(sha) ?? null,
    recentIssues: async () => [], pr: async () => null, comment: async () => ({ ok: true as const, url: '' })
  } satisfies BotGithub;
  const cur = new Map<string, string>();
  const cursors = {
    cursor: (b: string, k: string) => cur.get(`${b}|${k}`) ?? null,
    setCursor: (b: string, k: string, v: string) => { cur.set(`${b}|${k}`, v); },
    pruneCursors: () => undefined
  };
  let now = 10_000;
  const emitted: InboundEvent[] = [];
  const seen = new Set<string>();
  const ctx: InboundContext = {
    now: () => now, bindings: async () => [], advance: async () => true,
    emit: async (_id, e) => { emitted.push(e); seen.add(e.externalId); }, skip: async () => undefined, seen: async (_id, ext) => seen.has(ext)
  };
  const b = { id: 'auto_1', params: { on: [
    { source: 'github', event: 'pr_opened', in: ['acme/web'] }, { source: 'github', event: 'pr_merged', in: ['acme/web'] },
    { source: 'github', event: 'ci_failed', in: ['acme/web'], textContains: 'login' }
  ] } } as unknown as ConnectorBinding;
  const deps = { github, cursors, tokenFor: async () => 'tok' };
  assert.equal(await botEventPoll(ctx, deps, b), 0, '基线不触发');
  now = 20_000;
  checks.set('sha1', 'failing');
  pulls = [pr(1), pr(2, { createdAt: 15_000, body: 'docs' })];
  checks.set('sha2', 'failing');
  assert.equal(await botEventPoll(ctx, deps, b), 2);
  assert.deepEqual(emitted.map((e) => e.externalId).sort(), ['gh:acme/web#1:ci_failed:sha1', 'gh:acme/web#2:pr_opened:15000']);
  // 新开的 #2 检查失败，但正文不含 login：过滤掉
  now = 30_000;
  assert.equal(await botEventPoll(ctx, deps, b), 0, '同一个 sha 同一结论不再触发');
  pulls = [pr(1, { state: 'merged', mergedAt: 29_500 }), pr(2, { createdAt: 15_000, body: 'docs' })];
  now = 40_000;
  assert.equal(await botEventPoll(ctx, deps, b), 1);
  assert.equal(emitted.at(-1)!.externalId, 'gh:acme/web#1:pr_merged:29500');
  assert.equal(await botEventPoll(ctx, deps, b), 0, '重复轮询靠 externalId 去重');
});
