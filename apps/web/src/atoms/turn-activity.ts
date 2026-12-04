import type { TurnHint } from './turn-hint.ts';

/** 不用客户端观察时间充当运行时长；视觉文案和读屏说明同源。 */
export function turnActivityCopy(hint: TurnHint): { text: string; accessible: string } {
  return hint.stage === 'runtime'
    ? { text: '正在工作…', accessible: `正在工作。${hint.detail}` }
    : { text: hint.text, accessible: hint.detail };
}
