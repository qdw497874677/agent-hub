import { z } from 'zod';
import { err, forbidden, invalid, notFound, THREAD_OPEN_TOOL_SCOPE, THREAD_OPEN_RECEIPT_TOOL_SCOPE, type DomainError, type Principal, type Result, type ToolContext, type ToolDescriptor, type ToolProvider } from '@agent-hub/domain';

export interface ThreadToolActor {
  readonly kind: 'agent';
  readonly principal: Principal;
  readonly sourceSessionId: string;
  readonly sourceTurnId: string;
  readonly sourceDeliveryId: string;
  readonly grantId: string;
}
export type ThreadToolSource = { readonly kind: 'session'; readonly id: string };
const id = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/);
const input = z.object({
  requestKey: id,
  position: z.enum(['topLevel', 'child']),
  context: z.discriminatedUnion('kind', [z.object({ kind: z.literal('fresh') }).strict(), z.object({ kind: z.literal('fork'), turnId: id.optional() }).strict()]),
  firstTurn: z.discriminatedUnion('kind', [z.object({ kind: z.literal('none') }).strict(), z.object({ kind: z.literal('send'), text: z.string().min(1).max(32000).refine(value => value.trim().length > 0) }).strict()]),
  target: z.object({ agentId: id, model: z.string().min(1).max(512).optional() }).strict().optional(),
  title: z.string().min(1).max(200).optional()
}).strict();
const receiptInput = z.object({ requestKey: id }).strict();
export type ThreadToolOpenInput = z.infer<typeof input> & { readonly source: ThreadToolSource };

export interface ThreadToolDeps {
  /** Must prove the active canonical execution and its human turn on every call. */
  readonly actorFor: (ctx: ToolContext) => Promise<ThreadToolActor | null>;
  /** Resolve only a uniquely accepted request for this grant, rechecking current read authority. */
  readonly receiptActorFor: (ctx: ToolContext, requestKey: string) => Promise<ThreadToolActor | null>;
  readonly open: (actor: ThreadToolActor, input: ThreadToolOpenInput) => Promise<Result<unknown, DomainError>>;
  readonly receipt: (actor: ThreadToolActor, requestKey: string, source: ThreadToolSource) => Promise<Result<unknown, DomainError>>;
  readonly continueFirst: (actor: ThreadToolActor, requestKey: string, source: ThreadToolSource) => Promise<Result<unknown, DomainError>>;
}

const idSchema = { type: 'string', minLength: 1, maxLength: 128 };
const tools: readonly ToolDescriptor[] = [
  { name: 'thread.open', version: 1, scope: THREAD_OPEN_TOOL_SCOPE, perMinute: 6, omitAuditPayload: true,
    description: 'Open a thread from your current execution. Choose position, context and whether to send a first turn independently; reuse requestKey on retry.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['requestKey', 'position', 'context', 'firstTurn'], properties: {
      requestKey: idSchema, position: { enum: ['topLevel', 'child'] },
      context: { oneOf: [{ type: 'object', required: ['kind'], properties: { kind: { const: 'fresh' } }, additionalProperties: false }, { type: 'object', required: ['kind'], properties: { kind: { const: 'fork' }, turnId: idSchema }, additionalProperties: false }] },
      firstTurn: { oneOf: [{ type: 'object', required: ['kind'], properties: { kind: { const: 'none' } }, additionalProperties: false }, { type: 'object', required: ['kind', 'text'], properties: { kind: { const: 'send' }, text: { type: 'string', minLength: 1, maxLength: 32000 } }, additionalProperties: false }] },
      target: { type: 'object', properties: { agentId: idSchema, model: { type: 'string', minLength: 1, maxLength: 512 } }, required: ['agentId'], additionalProperties: false }, title: { type: 'string', minLength: 1, maxLength: 200 }
    } } },
  { name: 'thread.open_receipt', version: 1, scope: THREAD_OPEN_RECEIPT_TOOL_SCOPE, omitAuditPayload: true,
    description: 'Read the receipt for an earlier open request from this execution; this never starts or retries work.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['requestKey'], properties: { requestKey: idSchema } } },
  { name: 'thread.continue_first', version: 1, scope: THREAD_OPEN_TOOL_SCOPE, omitAuditPayload: true,
    description: 'Explicitly continue the first turn of an earlier request from this current execution.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['requestKey'], properties: { requestKey: idSchema } } }
];

export function createThreadToolProvider(deps: ThreadToolDeps): ToolProvider {
  return { id: 'thread-open', tools: () => tools, async call(name, raw, ctx) {
    if (name !== 'thread.open' && name !== 'thread.open_receipt' && name !== 'thread.continue_first') return err(notFound('未知工具'));
    const parsed = name === 'thread.open' ? input.safeParse(raw) : receiptInput.safeParse(raw);
    if (!parsed.success) return err(invalid('Thread 工具参数不合法'));
    const actor = name === 'thread.open_receipt' ? await deps.receiptActorFor(ctx, parsed.data.requestKey) : await deps.actorFor(ctx);
    if (!actor || actor.kind !== 'agent' || actor.grantId !== ctx.grant.id || actor.sourceSessionId !== ctx.grant.sessionId || !ctx.grant.actor || ctx.grant.actor.via !== 'web' || ctx.grant.actor.userId !== actor.principal.user.id)
      return err(forbidden('无法证明当前执行的授权'));
    const source: ThreadToolSource = { kind: 'session', id: actor.sourceSessionId };
    if (name === 'thread.open') return deps.open(actor, { ...(parsed.data as z.infer<typeof input>), source });
    if (name === 'thread.continue_first') return deps.continueFirst(actor, parsed.data.requestKey, source);
    return deps.receipt(actor, parsed.data.requestKey, source);
  } };
}
