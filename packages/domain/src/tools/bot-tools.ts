import { invalid, type DomainError } from '../errors.ts';
import type { ToolContext, ToolDescriptor, ToolProvider } from '../ports/tool-provider.ts';
import { err, type Result } from '../result.ts';
import { BOT_DOC_MAX, MEMORY_LINE_MAX } from '../bots/model.ts';
import { CHOICES_MAX, ITEM_LINK_KINDS, ITEM_STATUSES, ITEM_TEXT_MAX, ITEM_TITLE_MAX } from '../bots/items.ts';
import { notImplemented } from '../errors.ts';

/**
 * Bot v2 工具（ADR 0040 §4.2）：只签给 bot_chats 里登记的会话（scope 'bot'）。
 * 规则（谁能改 SOUL、哪一轮能写记忆）在端口实现里按这条会话的来源实时判。
 */
export interface BotToolsPort {
  self(sessionId: string): Promise<Result<unknown, DomainError>>;
  soulUpdate(sessionId: string, body: string, reason: string, now: number): Promise<Result<unknown, DomainError>>;
  memoryAdd(sessionId: string, line: string, topic: string | undefined, now: number): Promise<Result<unknown, DomainError>>;
  memoryForget(sessionId: string, fact: string, now: number): Promise<Result<unknown, DomainError>>;
  memoryRead(sessionId: string, path: string): Promise<Result<unknown, DomainError>>;
  newChat(sessionId: string, now: number): Promise<Result<unknown, DomainError>>;
  /** 已结束工作的流水账：memory/journal/<YYYY-MM>.md 一行（P7）。 */
  memoryJournal?(sessionId: string, line: string, now: number): Promise<Result<unknown, DomainError>>;
  /** 待办（P2）：op = add | set | done | cancel | comment | link | list | show。 */
  item?(op: BotItemOp, args: Record<string, unknown>, sessionId: string, now: number): Promise<Result<unknown, DomainError>>;
  /** 派 worker（P2）：op = start | list | message | stop。 */
  work?(op: BotWorkOp, args: Record<string, unknown>, sessionId: string, now: number): Promise<Result<unknown, DomainError>>;
  /** 问另一个 Bot（P3）。 */
  askBot?(args: Record<string, unknown>, sessionId: string, now: number): Promise<Result<unknown, DomainError>>;
  automation?(op: BotAutomationOp, args: Record<string, unknown>, sessionId: string, now: number): Promise<Result<unknown, DomainError>>;
}
export type BotAutomationOp = 'create' | 'edit' | 'list' | 'pause' | 'resume' | 'remove' | 'trigger_options';
export type BotItemOp = 'add' | 'set' | 'done' | 'cancel' | 'comment' | 'link' | 'list' | 'show' | 'reassign' | 'suggest';
export type BotWorkOp = 'start' | 'list' | 'message' | 'stop' | 'forget';

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });

export const BOT_TOOLS: readonly ToolDescriptor[] = [
  { name: 'bot.self', version: 1, scope: 'bot', perMinute: 30, description: 'Who you are: name, @handle, owner, home, granted projects, and who is asking this turn.', inputSchema: obj({}) },
  {
    name: 'bot.soul.update', version: 1, scope: 'bot', perMinute: 10,
    description: 'Replace your SOUL.md (purpose first, then "## 怎么干活"). Only on first run or when your owner is asking. Editing the file in your home dir has no effect.',
    inputSchema: obj({ body: { type: 'string', minLength: 1, maxLength: BOT_DOC_MAX }, reason: { type: 'string', minLength: 1, maxLength: 300 } }, ['body', 'reason'])
  },
  {
    name: 'bot.memory.add', version: 1, scope: 'bot', perMinute: 20,
    description: `Remember one durable fact as a dated line in MEMORY.md (max ${MEMORY_LINE_MAX} chars), or append to memory/<topic>.md. No secrets, no work status.`,
    inputSchema: obj({ line: { type: 'string', minLength: 1, maxLength: MEMORY_LINE_MAX }, topic: { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,60}$' } }, ['line'])
  },
  {
    name: 'bot.memory.forget', version: 1, scope: 'bot', perMinute: 20,
    description: 'Delete one line from MEMORY.md by its exact text (date prefix optional). Kept in history.',
    inputSchema: obj({ fact: { type: 'string', minLength: 1, maxLength: MEMORY_LINE_MAX } }, ['fact'])
  },
  {
    name: 'bot.memory.read', version: 1, scope: 'bot', perMinute: 60,
    description: 'Read MEMORY.md, SOUL.md or memory/<topic>.md.',
    inputSchema: obj({ path: { type: 'string', minLength: 1, maxLength: 100, default: 'MEMORY.md' } })
  },
  {
    name: 'bot.memory.journal', version: 1, scope: 'bot', perMinute: 20,
    description: 'Log one line about work that finished (what, PR, outcome) to memory/journal/<YYYY-MM>.md. Use this instead of MEMORY.md for work history.',
    inputSchema: obj({ line: { type: 'string', minLength: 1, maxLength: MEMORY_LINE_MAX } }, ['line'])
  },
  {
    name: 'bot.suggest', version: 1, scope: 'bot', perMinute: 10,
    description: 'Suggest a next step to your owner (shown under Suggestions; they accept or dismiss it). Use this in look-around turns instead of starting work.',
    inputSchema: obj({ title: { type: 'string', minLength: 1, maxLength: ITEM_TITLE_MAX }, why: { type: 'string', maxLength: ITEM_TEXT_MAX } }, ['title'])
  },
  { name: 'bot.new_chat', version: 1, scope: 'bot', perMinute: 5, description: 'End this Home Chat and start a fresh one that re-reads SOUL and MEMORY. Owner turns only.', inputSchema: obj({}) },
  ...BOT_ITEM_TOOLS(),
  ...BOT_WORK_TOOLS(),
  ...BOT_AUTOMATION_TOOLS(),
  {
    name: 'bot.ask_bot', version: 1, scope: 'bot', perMinute: 10,
    description: 'Ask another bot in your team (by @handle) a question, or hand work off to it. Its answer comes back to this chat as a "[@handle 回复]" message. The person asking you must be allowed to ask it.',
    inputSchema: obj({ to: { type: 'string', minLength: 1, maxLength: 41 }, text: { type: 'string', minLength: 1, maxLength: 8000 }, kind: { type: 'string', enum: ['question', 'handoff'] } }, ['to', 'text'])
  }
];

function BOT_ITEM_TOOLS(): ToolDescriptor[] {
  const item = { type: 'integer', minimum: 1, description: 'Item number (#n).' };
  const status = { type: 'string', enum: [...ITEM_STATUSES] };
  return [
    { name: 'bot.item.add', version: 1, scope: 'bot', perMinute: 20, description: 'Create a to-do item for something you promised. Returns its #number.',
      inputSchema: obj({ title: { type: 'string', minLength: 1, maxLength: ITEM_TITLE_MAX }, description: { type: 'string', maxLength: ITEM_TEXT_MAX }, done_means: { type: 'string', maxLength: 500 }, status }, ['title']) },
    { name: 'bot.item.set', version: 1, scope: 'bot', perMinute: 30, description: 'Change an item: status (needs_you requires question, optional choices[]; waiting requires waiting_on), title, description or done_means.',
      inputSchema: obj({ item, status, title: { type: 'string', maxLength: ITEM_TITLE_MAX }, description: { type: 'string', maxLength: ITEM_TEXT_MAX }, done_means: { type: 'string', maxLength: 500 }, waiting_on: { type: 'string', maxLength: 300 }, question: { type: 'string', maxLength: ITEM_TEXT_MAX }, choices: { type: 'array', maxItems: CHOICES_MAX, items: { type: 'string', maxLength: 80 } } }, ['item']) },
    { name: 'bot.item.done', version: 1, scope: 'bot', perMinute: 30, description: 'Mark an item done, with a short conclusion.', inputSchema: obj({ item, note: { type: 'string', maxLength: ITEM_TEXT_MAX } }, ['item']) },
    { name: 'bot.item.cancel', version: 1, scope: 'bot', perMinute: 30, description: 'Cancel an item, with why.', inputSchema: obj({ item, note: { type: 'string', maxLength: ITEM_TEXT_MAX } }, ['item']) },
    { name: 'bot.item.comment', version: 1, scope: 'bot', perMinute: 30, description: 'Add a comment (conclusions, frozen heads) to an item.', inputSchema: obj({ item, text: { type: 'string', minLength: 1, maxLength: ITEM_TEXT_MAX } }, ['item', 'text']) },
    { name: 'bot.item.link', version: 1, scope: 'bot', perMinute: 30, description: 'Link an item to a work id, PR URL, URL or artifact.',
      inputSchema: obj({ item, kind: { type: 'string', enum: [...ITEM_LINK_KINDS] }, ref: { type: 'string', minLength: 1, maxLength: 500 } }, ['item', 'kind', 'ref']) },
    { name: 'bot.item.reassign', version: 1, scope: 'bot', perMinute: 10, description: 'Hand an open item to your owner ("owner": it becomes a Needs-you card with your note) or to another bot of the same owner ("@handle": it moves to that bot\'s Home Chat).',
      inputSchema: obj({ item, to: { type: 'string', minLength: 1, maxLength: 41 }, note: { type: 'string', maxLength: ITEM_TEXT_MAX } }, ['item', 'to']) },
    { name: 'bot.item.list', version: 1, scope: 'bot', perMinute: 30, description: 'List your items (open by default).', inputSchema: obj({ status: { type: 'string', enum: ['open', 'all', ...ITEM_STATUSES] } }) },
    { name: 'bot.item.show', version: 1, scope: 'bot', perMinute: 60, description: 'Show one item with its events and links.', inputSchema: obj({ item }, ['item']) }
  ];
}

function BOT_WORK_TOOLS(): ToolDescriptor[] {
  const work = { type: 'string', minLength: 1, maxLength: 80, description: 'Work id from bot.work.start / list.' };
  return [
    { name: 'bot.work.start', version: 1, scope: 'bot', perMinute: 4,
      description: 'Hand code work to a worker session in a granted project: a new task and a temporary git worktree; the worker opens a PR with git.pr and its report comes back to this chat. Check bot.work.list first.',
      inputSchema: obj({ project: { type: 'string', minLength: 1, maxLength: 120, description: 'Granted project id (see bot.self).' }, spec: { type: 'string', minLength: 1, maxLength: 16000 }, item: { type: 'integer', minimum: 1 }, existing_workdir: { type: 'boolean', description: 'Run in the project long-lived workdir instead of a temporary worktree.' } }, ['project', 'spec']) },
    { name: 'bot.work.list', version: 1, scope: 'bot', perMinute: 30, description: 'List work you handed out, with state and PR.', inputSchema: obj({}) },
    { name: 'bot.work.message', version: 1, scope: 'bot', perMinute: 10, description: 'Send follow-up instructions to a worker you started.', inputSchema: obj({ work, text: { type: 'string', minLength: 1, maxLength: 16000 } }, ['work', 'text']) },
    { name: 'bot.work.stop', version: 1, scope: 'bot', perMinute: 10, description: 'Stop a worker you started.', inputSchema: obj({ work }, ['work']) },
    { name: 'bot.work.forget', version: 1, scope: 'bot', perMinute: 10, description: 'Drop a finished or abandoned worker from your work list (does not stop it).', inputSchema: obj({ work }, ['work']) }
  ];
}

const rec = (input: unknown): Record<string, unknown> => (input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {});
const str = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() !== '' ? value : undefined);

export function createBotToolProvider(port: BotToolsPort): ToolProvider {
  return {
    id: 'bot',
    tools: () => BOT_TOOLS,
    async call(name: string, input: unknown, ctx: ToolContext): Promise<Result<unknown, DomainError>> {
      const args = rec(input);
      const sessionId = ctx.grant.sessionId as string;
      switch (name) {
        case 'bot.self': return port.self(sessionId);
        case 'bot.soul.update': {
          const body = str(args.body); const reason = str(args.reason);
          if (!body || !reason) return err(invalid('body 和 reason 都要填'));
          return port.soulUpdate(sessionId, body, reason, ctx.now);
        }
        case 'bot.memory.add': {
          const line = str(args.line);
          if (!line) return err(invalid('line 不能为空'));
          return port.memoryAdd(sessionId, line, str(args.topic), ctx.now);
        }
        case 'bot.memory.forget': {
          const fact = str(args.fact);
          if (!fact) return err(invalid('fact 不能为空'));
          return port.memoryForget(sessionId, fact, ctx.now);
        }
        case 'bot.memory.read': return port.memoryRead(sessionId, str(args.path) ?? 'MEMORY.md');
        case 'bot.new_chat': return port.newChat(sessionId, ctx.now);
        case 'bot.memory.journal': {
          const line = str(args.line);
          if (!line) return err(invalid('line 不能为空'));
          return port.memoryJournal ? port.memoryJournal(sessionId, line, ctx.now) : err(notImplemented('工作日志'));
        }
        case 'bot.suggest': return port.item ? port.item('suggest', args, sessionId, ctx.now) : err(notImplemented('建议'));
        default:
          if (name === 'bot.ask_bot') return port.askBot ? port.askBot(args, sessionId, ctx.now) : err(notImplemented('问另一个 Bot'));
          if (name.startsWith('bot.item.')) return port.item ? port.item(name.slice(9) as BotItemOp, args, sessionId, ctx.now) : err(notImplemented('待办'));
          if (name === 'bot.trigger_options') return port.automation ? port.automation('trigger_options', args, sessionId, ctx.now) : err(notImplemented('自动化'));
          if (name.startsWith('bot.automation.')) return port.automation ? port.automation(name.slice(15) as BotAutomationOp, args, sessionId, ctx.now) : err(notImplemented('自动化'));
          if (name.startsWith('bot.work.')) return port.work ? port.work(name.slice(9) as BotWorkOp, args, sessionId, ctx.now) : err(notImplemented('派 worker')); return err(invalid(`未知工具 ${name}`));
      }
    }
  };
}

function BOT_AUTOMATION_TOOLS(): ToolDescriptor[] {
  const rule = {
    type: 'object', properties: {
      source: { type: 'string', enum: ['github', 'feishu', 'fake', 'webhook'] }, event: { type: 'string', maxLength: 40 },
      in: { type: 'array', items: { type: 'string', maxLength: 201 }, maxItems: 10 }, textContains: { type: 'string', maxLength: 100 }, from: { type: 'array', items: { type: 'string', maxLength: 120 }, maxItems: 20 }
    }, required: ['source', 'event'], additionalProperties: false
  };
  const trigger = {
    type: 'object', properties: {
      kind: { type: 'string', enum: ['schedule', 'every', 'event', 'once'] }, cron: { type: 'string', maxLength: 100 }, rrule: { type: 'string', maxLength: 300 },
      preset: { type: 'string', enum: ['hourly', 'daily', 'weekdays', 'weekly'] }, at: { type: ['integer', 'string', 'null'] }, weekday: { type: 'integer', minimum: 0, maximum: 6 },
      everyMin: { type: 'integer', minimum: 5, maximum: 10080 }, on: { type: 'array', items: rule, maxItems: 5 }
    }, required: ['kind'], additionalProperties: false
  };
  const runsIn = { type: 'string', pattern: '^(new|main|(chat|group):[A-Za-z0-9_-]{1,80})$' };
  const resultsTo = { type: 'string', maxLength: 260, description: 'chat | none | home | thread | channel:<feishu|fake>:<id> | issue:<owner/repo#n>' };
  const extra = { letBotReact: { type: 'boolean' }, item: { type: 'integer', minimum: 1 } };
  const id = { type: 'string', minLength: 1, maxLength: 80 };
  return [
    { name: 'bot.trigger_options', version: 1, scope: 'bot', perMinute: 30, description: 'List the trigger kinds, where-to-run and where-results-go options. Call this before bot.automation.create.', inputSchema: obj({}) },
    {
      name: 'bot.automation.create', version: 1, scope: 'bot', perMinute: 10,
      description: 'Create an automation that sends yourself `prompt`: on a wall-clock schedule (cron / preset / RRULE, in your time zone), every N minutes, when an event happens (GitHub PR/CI/issue, Feishu message, webhook), or once (at a time and/or when an event arrives; link `item` to note on that item when the wait ends). Choose where it runs (runsIn) and where results go (resultsTo). Call bot.trigger_options first. Runs as your owner; that turn cannot write memory.',
      inputSchema: obj({ name: { type: 'string', minLength: 1, maxLength: 60 }, prompt: { type: 'string', minLength: 1, maxLength: 4000 }, trigger, runsIn, resultsTo, ...extra }, ['name', 'prompt', 'trigger'])
    },
    { name: 'bot.automation.edit', version: 1, scope: 'bot', perMinute: 10, description: 'Change an automation\'s name, prompt, trigger, runsIn, resultsTo or letBotReact.', inputSchema: obj({ id, name: { type: 'string', minLength: 1, maxLength: 60 }, prompt: { type: 'string', minLength: 1, maxLength: 4000 }, trigger, runsIn, resultsTo, ...extra }, ['id']) },
    { name: 'bot.automation.list', version: 1, scope: 'bot', perMinute: 30, description: 'List your automations with their last runs.', inputSchema: obj({}) },
    { name: 'bot.automation.pause', version: 1, scope: 'bot', perMinute: 10, description: 'Pause an automation.', inputSchema: obj({ id }, ['id']) },
    { name: 'bot.automation.resume', version: 1, scope: 'bot', perMinute: 10, description: 'Resume a paused automation. Owner turns only.', inputSchema: obj({ id }, ['id']) },
    { name: 'bot.automation.remove', version: 1, scope: 'bot', perMinute: 10, description: 'Delete an automation.', inputSchema: obj({ id }, ['id']) }
  ];
}
