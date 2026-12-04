import type { TurnHint } from './turn-hint.ts';
import { turnActivityCopy } from './turn-activity.ts';

/** T3 风格的时间线工作行；投递和运行时使用同一安静的视觉层级。 */
export function TurnActivity({ hint, compact = false }: { hint: TurnHint; compact?: boolean }) {
  const copy = turnActivityCopy(hint);
  return (
    <div
      data-testid={compact ? 'card-turn-hint' : 'turn-hint'}
      data-stage={hint.stage}
      data-phase={hint.phase}
      role="status"
      title={hint.detail}
      aria-label={copy.accessible}
      className="min-w-0 border-b border-hair/60 px-1 pb-2 pt-1 text-meta leading-relaxed text-tertiary"
    >
      {copy.text}
    </div>
  );
}
