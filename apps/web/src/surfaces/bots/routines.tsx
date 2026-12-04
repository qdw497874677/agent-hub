import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { botsV2Api, type BotV2Routine, type BotV2View } from '../../shell/api.ts';
import { INPUT, SMALL, errorText } from '../../shell/admin/shared.tsx';
import { BOTS_V2_KEY } from './shared.tsx';

const STATE: Record<string, string> = { running: '在跑', done: '完成', failed: '失败', skipped: '跳过' };
const time = (at: number) => new Date(at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const NOTE: Record<BotV2Routine['kind'], string> = {
  'look-around': '看一圈待办、派出去的活和自动化，只用只读工具；结果在「巡视」对话里。',
  tidy: '合并重复、删掉过时的记忆；不给工具，整理完能撤销。'
};

/** 后台例行（ADR 0040 P6）：巡视、整理记忆。默认关，只用 hub 托管的 glm-5.3-flash。 */
export function BotRoutines({ bot }: { bot: BotV2View }) {
  const key = [...BOTS_V2_KEY, 'routines', bot.botId];
  const q = useQuery({ queryKey: key, queryFn: () => botsV2Api.routines(bot.botId), refetchInterval: 10_000, enabled: bot.canManage });
  if (!bot.canManage) return null;
  return <section className="flex flex-col gap-2 border-t border-hair pt-4" data-testid="bot-routines">
    <h2 className="text-meta font-medium text-secondary">后台例行</h2>
    <p className="text-meta text-tertiary">默认关。只用 hub 托管的 {q.data?.model.split('/').pop() ?? 'glm-5.3-flash'}，不换别的模型。</p>
    {q.data && !q.data.modelReady ? <p role="status" data-testid="bot-routines-model" className="rounded-[8px] bg-[#fdf6e9] px-3 py-2 text-meta text-[#8a5a0b]">{q.data.modelProblem}</p> : null}
    {q.isError ? <p role="alert" className="text-meta text-rust">{errorText(q.error)}</p> : null}
    <ul className="flex flex-col gap-2">{(q.data?.routines ?? []).map((r) => <RoutineRow key={r.kind} bot={bot} r={r} ready={!!q.data?.modelReady} />)}</ul>
  </section>;
}

function RoutineRow({ bot, r, ready }: { bot: BotV2View; r: BotV2Routine; ready: boolean }) {
  const qc = useQueryClient();
  const refresh = () => void qc.invalidateQueries({ queryKey: [...BOTS_V2_KEY, 'routines', bot.botId] });
  const [focus, setFocus] = useState(r.focus);
  const set = useMutation({ mutationFn: (patch: { on?: boolean; every?: string; focus?: string; weekdaysOnly?: boolean }) => botsV2Api.setRoutine(bot.botId, r.kind, patch), onSuccess: refresh });
  const run = useMutation({ mutationFn: () => botsV2Api.runRoutine(bot.botId, r.kind), onSuccess: () => setTimeout(refresh, 800) });
  const undo = useMutation({ mutationFn: (runId: string) => botsV2Api.undoRoutine(bot.botId, runId), onSuccess: () => { refresh(); void qc.invalidateQueries({ queryKey: [...BOTS_V2_KEY] }); } });
  const error = set.error ?? run.error ?? undo.error;
  return <li data-testid="bot-routine" data-kind={r.kind} data-on={r.on ? '1' : '0'} className="rounded-[10px] border border-hair px-3 py-2.5">
    <div className="flex items-start gap-2">
      <span className={`mt-1.5 size-2 shrink-0 rounded-full ${r.on ? 'bg-[#3f8f5a]' : 'bg-fg-faint'}`} aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="text-sub font-medium text-primary">{r.label}</p>
        <p className="text-meta text-tertiary">{NOTE[r.kind]}</p>
        <p className="text-meta text-tertiary" data-testid="bot-routine-tz">按 {r.timeZone} 的时间</p>
      </div>
      <div className="flex shrink-0 flex-wrap justify-end gap-1.5">
        <select aria-label="节奏" className={`${INPUT} min-h-[32px] w-auto py-0`} value={r.every} onChange={(e) => set.mutate({ every: e.target.value })}>
          {r.everyOptions.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
        </select>
        {r.kind === 'look-around' ? <label className="flex items-center gap-1 text-meta text-secondary"><input type="checkbox" data-testid="bot-routine-weekdays" checked={r.weekdaysOnly} onChange={(e) => set.mutate({ weekdaysOnly: e.target.checked })} />只在工作日</label> : null}
        <button type="button" className={SMALL} data-testid="bot-routine-run" disabled={!ready || run.isPending} onClick={() => run.mutate()}>运行</button>
        <button type="button" className={SMALL} data-testid="bot-routine-toggle" disabled={!r.on && !ready} onClick={() => set.mutate({ on: !r.on })}>{r.on ? '关' : '开'}</button>
      </div>
    </div>
    {r.kind === 'look-around' ? <form className="mt-2 flex gap-2" onSubmit={(e) => { e.preventDefault(); set.mutate({ focus }); }}>
      <input aria-label="重点" data-testid="bot-routine-focus" className={`${INPUT} min-w-0 flex-1`} maxLength={300} placeholder="重点看什么（可选）" value={focus} onChange={(e) => setFocus(e.target.value)} />
      <button type="submit" className={SMALL} disabled={focus === r.focus || set.isPending}>保存</button>
    </form> : null}
    {r.runs.length > 0 ? <ol className="mt-2 flex flex-col gap-1" aria-label="最近运行">{r.runs.map((x) => <li key={x.id} data-testid="bot-routine-last" data-state={x.state} className="flex items-center gap-2 text-meta">
      <span className={x.state === 'failed' ? 'text-rust' : x.state === 'done' ? 'text-secondary' : 'text-[#8a5a0b]'}>{time(x.at)} {STATE[x.state] ?? x.state}</span>
      <span className="min-w-0 flex-1 truncate text-tertiary">{x.summary}</span>
      {x.undoVersion !== null && !x.undone ? <button type="button" className={SMALL} data-testid="bot-routine-undo" disabled={undo.isPending} onClick={() => undo.mutate(x.id)}>撤销</button> : x.undone ? <span className="text-tertiary">已撤销</span> : null}
    </li>)}</ol> : null}
    {error ? <p role="alert" className="mt-1 text-meta text-rust">{errorText(error)}</p> : null}
  </li>;
}
