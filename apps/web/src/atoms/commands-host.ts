import type { SlashCommand } from './attachments.ts';

export interface ComposerCommand extends SlashCommand {
  readonly source: 'Hub' | '运行时';
  readonly disabled?: boolean;
}

/** A host supplies authorized actions; absence never falls back to Session writes. */
export interface ComposerCommandHost {
  onNew?: () => Promise<unknown>;
  onFork?: () => Promise<unknown>;
  forkBlocked?: string | null;
  onInterrupt?: () => Promise<unknown>;
}

export function hostCommands(host: ComposerCommandHost): ComposerCommand[] {
  const unavailable = async () => { throw new Error('当前不可用'); };
  return [
    { name: 'new', hint: host.onNew ? '新建对话草稿' : '当前不能新建对话', source: 'Hub', disabled: !host.onNew, run: host.onNew ?? unavailable },
    { name: 'fork', hint: host.forkBlocked ?? (host.onFork ? '从稳定回合分叉' : '当前不能分叉'), source: 'Hub', disabled: !host.onFork || !!host.forkBlocked, run: host.onFork ?? unavailable },
    ...(host.onInterrupt ? [{ name: 'interrupt', hint: '中断这一轮', source: 'Hub' as const, run: host.onInterrupt }] : [])
  ];
}

export function mergeCommands(local: readonly ComposerCommand[], runtime: readonly SlashCommand[]): ComposerCommand[] {
  return [...local, ...runtime.map(command => ({ ...command, source: '运行时' as const }))];
}
