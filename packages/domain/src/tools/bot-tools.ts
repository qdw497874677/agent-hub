import { invalid, type DomainError } from '../errors.ts';
import type { ToolContext, ToolDescriptor, ToolProvider } from '../ports/tool-provider.ts';
import { err, type Result } from '../result.ts';
import { BOT_DOC_MAX, MEMORY_LINE_MAX } from '../bots/model.ts';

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
}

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
  { name: 'bot.new_chat', version: 1, scope: 'bot', perMinute: 5, description: 'End this Home Chat and start a fresh one that re-reads SOUL and MEMORY. Owner turns only.', inputSchema: obj({}) }
];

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
        default: return err(invalid(`未知工具 ${name}`));
      }
    }
  };
}
