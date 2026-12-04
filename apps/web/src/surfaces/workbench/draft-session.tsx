/**
 * 草稿会话（设计 04）：任务行「开始会话」/ ⌘/Ctrl+Alt+N 直接进这里，光标在输入框。
 * 默认值沿用启动面板（上次用的工作目录、能用的 agent / 模型）；「改」就地展开完整面板。
 * 发第一句时才建会话：derive 带 firstPrompt，同一个请求里登记会话和第一条投递。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { DeriveDialog, type DraftLaunchHandle, type DraftLaunchState } from '../../shell/dialogs.tsx';
import { LaunchButton } from '../../ui/launch-form.tsx';
import { lastUsedWorkspace } from '../../shell/last-workspace.ts';
import type { CanvasDto, DeriveFirstPromptResult, SessionDto } from '../../shell/api.ts';

/** 切回旧弹框的开关（迁移期保留）：localStorage 里设成 '1' 就还走弹框。 */
export const LAUNCH_DIALOG_KEY = 'agent-hub.launchDialog';
export function draftLaunchEnabled(): boolean {
  try {
    return window.localStorage.getItem(LAUNCH_DIALOG_KEY) !== '1';
  } catch {
    return true;
  }
}

function newMessageId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `draft-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function DraftSession({
  canvas,
  taskId,
  worktreePlansAvailable,
  globalNav,
  onBack,
  onStarted
}: {
  canvas: CanvasDto;
  taskId: string;
  worktreePlansAvailable: boolean;
  globalNav?: ReactNode;
  onBack: () => void;
  /** 会话建好了；第一句没记上时带原因和原文，调用方把原文放回那条会话的输入框。 */
  onStarted: (session: SessionDto, failed: { text: string; message: string } | null) => void;
}) {
  const task = canvas.tasks.find((candidate) => candidate.id === taskId);
  // 没有可用的默认目录就先展开面板（「发送」灰着），有就收起只留一行摘要。
  const [open, setOpen] = useState(() => lastUsedWorkspace(canvas, taskId) === null);
  const [state, setState] = useState<DraftLaunchState | null>(null);
  const [text, setText] = useState('');
  const handle = useRef<DraftLaunchHandle | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const sent = useRef<string>('');
  useEffect(() => { input.current?.focus(); }, []);
  const [coarse] = useState(() => typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches === true);

  const canSend = state !== null && state.ready && text.trim() !== '';
  const send = () => {
    if (!canSend) return;
    sent.current = text;
    handle.current?.start({ text, clientMessageId: newMessageId() });
  };
  const onDerived = useCallback((session: SessionDto & { firstPrompt?: DeriveFirstPromptResult }) => {
    const first = session.firstPrompt;
    onStarted(session, first && !first.ok ? { text: sent.current, message: first.message } : null);
  }, [onStarted]);

  const status = state?.busy ?? state?.error ?? state?.hint ?? null;
  return (
    <div data-testid="draft-session" className="flex min-h-0 min-w-0 flex-1 flex-col bg-canvas">
      <header className="flex min-h-12 items-center gap-2 border-b border-hair px-3">
        {globalNav}
        <button type="button" onClick={onBack} aria-label="返回" className="min-h-[44px] min-w-[44px] text-secondary hover:text-primary md:min-h-8 md:min-w-8">‹</button>
        <h1 data-testid="draft-title" className="min-w-0 truncate text-body text-primary">
          新会话<span className="text-tertiary"> · {task?.title ?? '任务'}</span>
        </h1>
      </header>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 py-3 md:px-6">
        <div className="mx-auto w-full max-w-3xl">
          <DeriveDialog
            canvas={canvas}
            taskId={taskId}
            worktreePlansAvailable={worktreePlansAvailable}
            onDone={onBack}
            onDerived={onDerived}
            inline={{ open, onState: setState, handle }}
          />
          {open ? null : <p className="pt-8 text-center text-meta text-tertiary">第一句发出去时才建会话</p>}
        </div>
      </div>
      <div className="border-t border-hair px-3 pb-[max(env(safe-area-inset-bottom),0.75rem)] pt-2 md:px-6">
        <div className="mx-auto w-full max-w-3xl">
          <div className="flex min-w-0 items-center gap-2 text-meta">
            <p data-testid="draft-summary" className="min-w-0 flex-1 truncate text-secondary" title={state ? `${state.place} ｜ ${state.agent}` : undefined}>
              {state ? <>在 {state.place}<span className="text-tertiary"> ｜ </span>{state.agent}</> : '正在读取默认值…'}
            </p>
            <button type="button" data-testid="draft-change" aria-expanded={open} onClick={() => setOpen((value) => !value)} className="min-h-[44px] shrink-0 px-2 text-sage underline-offset-2 hover:underline md:min-h-7">
              {open ? '收起' : '改'}
            </button>
          </div>
          {status !== null ? (
            <p data-testid="draft-status" role={state?.error && !state.busy ? 'alert' : 'status'} aria-live="polite" className={`mb-1 text-meta ${state?.error && !state.busy ? 'text-rust' : 'text-secondary'}`}>{status}</p>
          ) : null}
          <div className="flex items-end gap-2">
            <textarea
              ref={input}
              data-testid="draft-input"
              aria-label="第一句"
              value={text}
              rows={3}
              placeholder={coarse ? '写第一句…' : '写第一句，Ctrl+Enter 发送'}
              disabled={state?.pending === true}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  send();
                }
              }}
              className="min-h-[88px] min-w-0 flex-1 resize-none rounded-control border border-hair bg-panel px-3 py-2 text-body text-primary outline-none focus:border-strong disabled:opacity-70"
            />
            <LaunchButton primary data-testid="draft-send" disabled={!canSend || state?.pending === true} onClick={send} className="min-h-[44px] shrink-0 md:min-h-9">
              {state?.pending ? '发送中…' : '发送'}
            </LaunchButton>
          </div>
        </div>
      </div>
    </div>
  );
}
