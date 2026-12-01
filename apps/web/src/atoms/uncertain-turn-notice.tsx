/** 结果未知时不提供自动重试，也不暗示原进程已退出。 */
export function UncertainTurnNotice({ compact = false }: { compact?: boolean }) {
  return <div role="status" data-testid={compact ? 'card-turn-uncertain' : 'turn-uncertain'} className={`border-l-2 border-ochre bg-ochre/10 text-ochre ${compact ? 'px-2 py-1 text-meta' : 'rounded-sm px-3 py-2 text-sub'}`}>
    <p className="font-medium">结果待确认</p>
    <p>原执行可能仍在运行或已经产生改动。请先核对会话记录和工作目录；如需另行继续，回到项目，在任务详情点「开会话」，从「工作位置」选择「新建空的临时目录」。没有任务时可先新建任务。</p>
  </div>;
}
