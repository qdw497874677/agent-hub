import type { TurnHint } from './turn-hint.ts';

/** 不用客户端观察时间充当运行时长；视觉文案和读屏说明同源。 */
export function turnActivityCopy(hint: TurnHint): { text: string; accessible: string } {
  if (hint.stage === 'runtime' && hint.seconds !== undefined) {
    const duration = hint.seconds < 60 ? `${hint.seconds} 秒` : `${Math.floor(hint.seconds / 60)} 分 ${hint.seconds % 60} 秒`;
    return { text: `正在工作 · ${duration}`, accessible: `正在工作 ${duration}。${hint.detail}` };
  }
  return hint.stage === 'runtime'
    ? { text: '正在工作…', accessible: `正在工作。${hint.detail}` }
    : { text: hint.text, accessible: hint.detail };
}
