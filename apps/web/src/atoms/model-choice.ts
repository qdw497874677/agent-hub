import { createContext, useContext, useSyncExternalStore } from 'react';

/**
 * 输入框里「还没生效的模型选择」（参照 t3code：模型是草稿的一部分，随下一条消息生效）。
 *
 * - `option`：同一来源的模型，本轮还在跑——等这一轮结束再切，不打断正在进行的回合。
 * - `restart`：跨来源（需要重启运行时）——不弹确认框，先记下，发送时再切，切好了才发；随时可以撤销。
 *
 * 只在内存里，按会话分开；不改变任何服务端能力，只是把「什么时候真的去切」挪到了下一次发送 / 本轮结束。
 */
export type DeferredModel =
  | { readonly kind: 'option'; readonly optionId: string; readonly model: string; readonly label: string }
  | { readonly kind: 'restart'; readonly model: string; readonly original: string; readonly label: string; readonly applying?: boolean };

const choices = new Map<string, DeferredModel>();
const listeners = new Set<() => void>();
const emit = () => { for (const listener of listeners) listener(); };

export function deferredModel(sessionId: string): DeferredModel | undefined {
  return choices.get(sessionId);
}

export function setDeferredModel(sessionId: string, choice: DeferredModel | null): void {
  if (choice === null) { if (!choices.delete(sessionId)) return; }
  else choices.set(sessionId, choice);
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useDeferredModel(sessionId: string): DeferredModel | undefined {
  return useSyncExternalStore(subscribe, () => choices.get(sessionId), () => undefined);
}

export type ModelPick = 'now' | 'defer-option' | 'defer-restart' | 'confirm-restart' | 'clear';

/**
 * 选中一行模型之后该做什么。`inline` 表示所在的输入框能显示「待切换」条（专注页）；
 * 画布卡片等没有这条的地方保持原来的确认框。
 */
export function modelPick(input: { readonly same: boolean; readonly restart: boolean; readonly running: boolean; readonly inline: boolean }): ModelPick {
  if (input.same) return 'clear';
  if (input.restart) return input.inline ? 'defer-restart' : 'confirm-restart';
  return input.inline && input.running ? 'defer-option' : 'now';
}

/** 专注页输入框提供：内嵌确认的挂载点 + 这一轮是否还在跑。 */
export interface ComposerInline {
  readonly slot: HTMLElement | null;
  readonly running: boolean;
}

export const ComposerInlineContext = createContext<ComposerInline | null>(null);

export function useComposerInline(): ComposerInline | null {
  return useContext(ComposerInlineContext);
}
