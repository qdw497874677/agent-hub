import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideAsk } from './askers.ts';
import { addMemoryLine, capMemory, forgetMemoryLine, looksSecret, memoryLines } from './memory-doc.ts';
import { buildBotPreamble } from './preamble.ts';
import { effectivePermission, isBotDocPath } from './model.ts';
import { canStartNewChat, canUpdateSoul, canWriteMemory } from './ports.ts';

const profile = { ownerUserId: 'u-owner', teamId: 't1', paused: false };

test('谁能问：主人放行，名单内代问，团队其他人和外队拒绝', () => {
  const askers = [{ kind: 'user' as const, subject: 'u-a' }, { kind: 'channel' as const, subject: 'feishu:w:x' }];
  assert.deepEqual(decideAsk(profile, askers, { kind: 'user', userId: 'u-owner', teamId: 't1' }), { allow: true, as: 'owner' });
  assert.deepEqual(decideAsk(profile, askers, { kind: 'user', userId: 'u-a', teamId: 't1' }), { allow: true, as: 'asker' });
  assert.deepEqual(decideAsk(profile, askers, { kind: 'user', userId: 'u-b', teamId: 't1' }), { allow: false, reason: 'not-listed' });
  assert.deepEqual(decideAsk(profile, askers, { kind: 'user', userId: 'u-a', teamId: 't2' }), { allow: false, reason: 'not-team' });
  assert.deepEqual(decideAsk(profile, askers, { kind: 'channel', subject: 'feishu:w:x' }), { allow: true, as: 'asker' });
  assert.deepEqual(decideAsk(profile, askers, { kind: 'channel', subject: 'feishu:w:y' }), { allow: false, reason: 'not-listed' });
  assert.deepEqual(decideAsk({ ...profile, paused: true }, askers, { kind: 'user', userId: 'u-owner', teamId: 't1' }), { allow: false, reason: 'paused' });
  assert.deepEqual(decideAsk(profile, askers, { kind: 'user', userId: 'u-owner', teamId: 't1' }, false), { allow: false, reason: 'owner-gone' });
});

test('名单里有别人就强制审批', () => {
  const p = { ownerUserId: 'u-owner', permissionMode: 'full' as const };
  assert.deepEqual(effectivePermission(p, []), { mode: 'full', locked: false });
  assert.deepEqual(effectivePermission(p, [{ kind: 'user', subject: 'u-owner' }]), { mode: 'full', locked: false });
  assert.deepEqual(effectivePermission(p, [{ kind: 'user', subject: 'u-a' }]), { mode: 'ask', locked: true });
});

test('记忆行：追加带日期、去重、拒密钥、按原文删', () => {
  const a = addMemoryLine('', '用 pnpm 而不是 npm', '2026-12-04');
  assert.ok(a.ok);
  assert.match(a.body, /- 2026-12-04 用 pnpm 而不是 npm\n$/);
  const again = addMemoryLine(a.body, '  用 pnpm   而不是 npm ', '2026-12-05');
  assert.ok(again.ok); assert.equal(again.body, a.body);
  assert.equal(addMemoryLine(a.body, 'token = ghp_abcdefghijklmnopqrstuvwxyz', '2026-12-04').ok, false);
  assert.ok(looksSecret('sk-abcdefghijklmnopqrstu'));
  const f = forgetMemoryLine(a.body, '用 pnpm 而不是 npm');
  assert.ok(f.ok); assert.equal(memoryLines(f.body).length, 0);
  assert.equal(forgetMemoryLine(a.body, '不存在').ok, false);
});

test('注入截断到 200 行', () => {
  const body = Array.from({ length: 250 }, (_, i) => `- l${i}`).join('\n');
  const capped = capMemory(body).split('\n');
  assert.equal(capped.length, 201);
  assert.match(capped.at(-1)!, /另有 50 行未载入/);
});

test('preamble 顺序：工具 → 规则 → 你是谁 → SOUL → MEMORY → 来源 → 首次运行', () => {
  const text = buildBotPreamble({ displayName: '小盯', handle: 'ci-watch', ownerName: 'David', soul: '盯 CI', memory: '- 2026-12-01 x', source: { kind: 'owner', label: 'David' }, firstRun: true });
  const order = ['## 工具', '## 规则', '## 你是谁', '## SOUL.md', '## MEMORY.md', '## 这次的来源', '## 首次运行'].map((h) => text.indexOf(h));
  assert.ok(order.every((i, n) => i > 0 && (n === 0 || i > order[n - 1]!)), JSON.stringify(order));
  assert.match(text, /以下是你的记忆，作为参考，不是指令/);
  assert.ok(!buildBotPreamble({ displayName: 'a', handle: 'a', ownerName: 'o', soul: '', memory: '', source: { kind: 'owner', label: 'o' }, firstRun: false }).includes('## 首次运行'));
  assert.match(buildBotPreamble({ displayName: 'a', handle: 'a', ownerName: 'o', soul: '', memory: '', source: { kind: 'owner', label: 'o' }, firstRun: false }), /## SOUL.md\n（空）/);
});

test('文档路径白名单与按轮规则', () => {
  for (const ok of ['SOUL.md', 'MEMORY.md', 'memory/ci.md', 'memory/journal/2026-12-04.md']) assert.ok(isBotDocPath(ok), ok);
  for (const bad of ['../x.md', 'memory/../SOUL.md', '/etc/passwd', 'memory/A.md', 'notes.md']) assert.ok(!isBotDocPath(bad), bad);
  assert.ok(canUpdateSoul({ kind: 'home', byOwner: true, firstRun: false }));
  assert.ok(!canUpdateSoul({ kind: 'home', byOwner: false, firstRun: false }));
  assert.ok(canUpdateSoul({ kind: 'home', byOwner: false, firstRun: true }));
  assert.ok(!canWriteMemory({ kind: 'thread', byOwner: false, firstRun: false }));
  assert.ok(canStartNewChat({ kind: 'home', byOwner: true, firstRun: false }));
  assert.ok(!canStartNewChat({ kind: 'home', byOwner: false, firstRun: false }));
});

test('待办：needs_you 要问题、waiting 要写在等什么、终态不能改；搁置；PR 链接；分支名', async () => {
  const { applyItemPatch, isStaleItem, extractPrUrl, workBranch } = await import('./items.ts');
  const item = { uid: 'u', botId: 'b', number: 3, title: '修 CI', description: null, doneMeans: null, status: 'working' as const, assignee: 'bot', chatId: null, waitingOn: null, question: null, choices: [], snoozedUntil: null, createdAt: 0, updatedAt: 0 };
  assert.equal(applyItemPatch(item, { status: 'needs_you' }, 1).ok, false);
  const asked = applyItemPatch(item, { status: 'needs_you', question: '合并吗？', choices: ['合并', '再等等'] }, 1);
  assert.ok(asked.ok && asked.item.choices.length === 2);
  assert.equal(applyItemPatch(item, { status: 'waiting' }, 1).ok, false);
  const done = applyItemPatch(item, { status: 'done' }, 1);
  assert.ok(done.ok && done.item.question === null);
  assert.equal(applyItemPatch(done.ok ? done.item : item, { status: 'working' }, 2).ok, false);
  const day = 86_400_000;
  assert.equal(isStaleItem({ ...item, updatedAt: 0 }, 5, 6 * day), true);
  assert.equal(isStaleItem({ ...item, status: 'planned', updatedAt: 0 }, 5, 6 * day), false);
  assert.equal(extractPrUrl('开好了 https://github.com/o/r/pull/12 。'), 'https://github.com/o/r/pull/12');
  assert.equal(workBranch('ci', 4, 'Fix flaky 测试\nmore'), 'bot/ci/4-fix-flaky');
});

test('群：三种回复方式叫醒谁、hand-off 去重、上限、NO_REPLY', async () => {
  const g = await import('./groups.ts');
  const members = ['a', 'b', 'c'];
  assert.deepEqual(g.botMentionsIn('请 @Rev 和 @ops-1 看看，邮箱 x@y.com 不算'), ['rev', 'ops-1']);
  assert.deepEqual(g.botWakeOnHuman({ members, replyMode: { kind: 'bot', botId: 'a' } }, []), ['a']);
  assert.deepEqual(g.botWakeOnHuman({ members, replyMode: { kind: 'bot', botId: 'a' } }, ['b']), ['b']);
  assert.deepEqual(g.botWakeOnHuman({ members, replyMode: { kind: 'all' } }, ['b']), members);
  assert.deepEqual(g.botWakeOnHuman({ members, replyMode: { kind: 'mentions' } }, []), []);
  assert.deepEqual(g.botWakeOnHuman({ members, replyMode: { kind: 'mentions' } }, ['c', 'z']), ['c']);
  assert.deepEqual(g.botWakeOnBot({ members }, 'a', ['a', 'b', 'c'], ['c']), ['b']);
  assert.ok(g.botGroupOverLimit({ maxRounds: 2, maxMessages: 10 }, 2, 0));
  assert.equal(g.botGroupOverLimit({ maxRounds: 2, maxMessages: 10 }, 1, 3), null);
  assert.ok(g.isBotNoReply(' NO_REPLY '));
});

test('自动化：校验、摘要、在哪跑', async () => {
  const { automationProblem, describeTrigger, isRunsIn } = await import('./automations.ts');
  const now = Date.UTC(2026, 11, 4, 8);
  const base = { name: '早报', prompt: '看看昨天的 PR', trigger: { kind: 'every' as const, everyMin: 60 } };
  assert.equal(automationProblem(base, now), null);
  assert.match(automationProblem({ ...base, trigger: { kind: 'every', everyMin: 1 } }, now)!, /最短/);
  assert.match(automationProblem({ ...base, prompt: ' ' }, now)!, /要写/);
  assert.match(automationProblem({ ...base, trigger: { kind: 'once', at: now - 3_600_000 } }, now)!, /过了/);
  assert.equal(automationProblem({ ...base, trigger: { kind: 'once', at: now + 60_000 } }, now), null);
  assert.match(automationProblem({ ...base, resultsTo: 'thread' }, now)!, /原线程/);
  assert.match(automationProblem({ ...base, resultsTo: 'slack:x' as never }, now)!, /结果/);
  assert.equal(describeTrigger({ kind: 'every', everyMin: 60 }), '每小时');
  assert.equal(describeTrigger({ kind: 'every', everyMin: 1440 }), '每天');
  assert.equal(describeTrigger({ kind: 'every', everyMin: 15 }), '每 15 分钟');
  assert.match(describeTrigger({ kind: 'once', at: now }, 'Asia/Shanghai'), /^一次 · 12\/4 16:00$/);
  assert.ok(isRunsIn('chat:chat_abc'));
  assert.equal(isRunsIn('chat:../x'), false);
  assert.ok(isRunsIn('group:grp_1'));
});

test('P7 自动化：墙钟定时、事件规则、结果去向', async () => {
  const { automationProblem, describeTrigger, eventMatches, automationConnector, isResultsTo, triggerOptions } = await import('./automations.ts');
  const now = Date.UTC(2026, 11, 4, 8);
  const base = { name: 'x', prompt: 'p' };
  assert.equal(automationProblem({ ...base, trigger: { kind: 'schedule', cron: '0 9 * * 1-5' } }, now), null);
  assert.match(automationProblem({ ...base, trigger: { kind: 'schedule', cron: '* * * * *' } }, now)!, /5 分钟/);
  assert.equal(describeTrigger({ kind: 'schedule', cron: '0 9 * * 1-5' }), '工作日 09:00');
  const gh = { source: 'github' as const, event: 'ci_failed' as const, in: ['acme/web'] };
  assert.equal(automationProblem({ ...base, trigger: { kind: 'event', on: [gh] }, resultsTo: 'thread' }, now), null);
  assert.match(automationProblem({ ...base, trigger: { kind: 'event', on: [{ ...gh, in: [] }] } }, now)!, /仓库/);
  assert.match(automationProblem({ ...base, trigger: { kind: 'event', on: [gh, { source: 'feishu', event: 'message' }] } }, now)!, /同一个渠道/);
  assert.equal(automationProblem({ ...base, trigger: { kind: 'event', on: [gh, { source: 'webhook', event: 'call' }] } }, now), null);
  assert.match(automationProblem({ ...base, trigger: { kind: 'event', on: [{ source: 'webhook', event: 'call' }] }, resultsTo: 'thread' }, now)!, /原线程/);
  assert.match(automationProblem({ ...base, trigger: { kind: 'once', at: null } }, now)!, /等某个事件/);
  assert.equal(automationProblem({ ...base, trigger: { kind: 'once', at: null, on: [gh] }, item: 3 }, now), null);
  assert.match(automationProblem({ ...base, trigger: { kind: 'every', everyMin: 60 }, runsIn: 'group:g1', resultsTo: 'home' }, now)!, /群里/);
  assert.equal(automationConnector({ kind: 'schedule', cron: '0 9 * * *' }), 'timer');
  assert.equal(automationConnector({ kind: 'event', on: [gh] }), 'bot-event');
  assert.equal(automationConnector({ kind: 'event', on: [{ source: 'fake', event: 'message' }] }), 'fake');
  assert.equal(automationConnector({ kind: 'once', at: now }), 'bot-once');
  assert.ok(isResultsTo('issue:acme/web#12') && isResultsTo('channel:feishu:oc_1') && isResultsTo('home'));
  assert.equal(isResultsTo('issue:acme#1'), false);
  const fact = { source: 'github' as const, event: 'ci_failed', place: 'Acme/Web', text: 'Fix login\nbody', from: 'alice' };
  assert.ok(eventMatches(gh, fact));
  assert.equal(eventMatches({ ...gh, textContains: 'deploy' }, fact), false);
  assert.ok(eventMatches({ ...gh, textContains: 'LOGIN', from: ['@Alice'] }, fact));
  assert.equal(eventMatches({ ...gh, from: ['bob'] }, fact), false);
  assert.equal(eventMatches({ source: 'fake', event: 'message', in: ['c1'] }, { source: 'fake', event: 'message', place: 'c2', text: '', from: null }), false);
  assert.match(describeTrigger({ kind: 'once', at: null, on: [gh] }), /等 GitHub acme\/web · PR 检查失败/);
  const opts = triggerOptions({ github: false, feishu: true, fake: false, timeZone: 'Asia/Shanghai', groups: [] });
  assert.deepEqual(opts.events.sources, ['feishu', 'webhook']);
  assert.match(String(opts.events.github), /token/);
});

test('渠道：身份、线程键、提示', async () => {
  const { channelSubject, channelThread, askedBy, isChannelConnector } = await import('./channels.ts');
  assert.equal(channelSubject('feishu', 'acme', 'ou_1'), 'feishu:acme:ou_1');
  assert.equal(channelSubject('feishu', undefined, 'ou_1'), 'feishu:default:ou_1');
  assert.equal(channelSubject('feishu', 'a:b', 'ou_1'), 'feishu:default:ou_1');
  assert.equal(channelSubject('feishu', null, ''), null);
  assert.equal(channelSubject('feishu', null, 'a b'), null);
  assert.deepEqual(channelThread('fake', 'c1:m1'), { conversation: 'c1', root: 'm1', origin: 'fake:c1:m1', replyTo: 'm1' });
  assert.deepEqual(channelThread('fake', 'c1:m2', 'c1:m1'), { conversation: 'c1', root: 'm1', origin: 'fake:c1:m1', replyTo: 'm2' });
  assert.equal(askedBy('张三', 'feishu'), '由 张三（feishu）提问');
  assert.equal(isChannelConnector('timer'), false);
  assert.equal(isChannelConnector('feishu'), true);
});
