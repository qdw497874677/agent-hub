import { err, forbidden, isSystem, type DomainError, type Result, type SessionId, type Subject, type ToolContext } from '@agent-hub/domain';

/** A script can only run for the explicit human invoker, never a session-owner fallback. */
export function createProjectScriptSubjectOf(
  provenanceGate: (sessionId: SessionId, ctx: ToolContext) => Promise<Result<Subject, DomainError>>
) {
  return async (sessionId: SessionId, ctx: ToolContext): Promise<Result<Subject, DomainError>> => {
    const actor = ctx.grant.actor;
    if (!actor?.userId || actor.via !== 'web') return err(forbidden('项目脚本需要可验证的当轮人类账号'));
    const checked = await provenanceGate(sessionId, ctx);
    if (!checked.ok) return checked;
    if (isSystem(checked.value) || checked.value.user.id !== actor.userId) {
      return err(forbidden('项目脚本执行身份与授权账号不一致'));
    }
    return checked;
  };
}
