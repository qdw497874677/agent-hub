import { useEffect, useState, type RefObject } from 'react';

/**
 * 待审批提醒（参照 t3code：有审批时输入框区域就能处理）：审批卡片还在时间线里，
 * 卡片滚出视野时在输入框上方钉一条「需要你批准 · 去处理」，点一下滚到卡片并把焦点放到「允许」。
 * 只做跳转，不在这里提交审批：提交、防重复、核对结果都留在卡片里，行为不变。
 */
export function ApprovalJump({ host }: { host: RefObject<HTMLElement | null> }) {
  const [target, setTarget] = useState<HTMLElement | null>(null);
  const [away, setAway] = useState(false);
  useEffect(() => {
    const find = () => {
      const cards = host.current?.querySelectorAll<HTMLElement>('[data-testid="msg-approval"][data-state="open"]');
      const last = cards && cards.length > 0 ? cards[cards.length - 1]! : null;
      setTarget((current) => current === last ? current : last);
    };
    find();
    const timer = window.setInterval(find, 1_000);
    return () => window.clearInterval(timer);
  }, [host]);
  useEffect(() => {
    if (target === null || typeof IntersectionObserver === 'undefined') { setAway(false); return; }
    const observer = new IntersectionObserver(([entry]) => setAway(entry !== undefined && !entry.isIntersecting), { threshold: 0.5 });
    observer.observe(target);
    return () => observer.disconnect();
  }, [target]);
  if (target === null || !away) return null;
  const go = () => {
    const smooth = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    target.scrollIntoView({ block: 'center', behavior: smooth ? 'smooth' : 'auto' });
    target.querySelector<HTMLElement>('[data-testid="approval-allow"]')?.focus({ preventScroll: true });
  };
  return (
    <div role="status" data-testid="approval-jump" className="mb-1.5 flex items-center justify-between gap-2 rounded-sm border-l-2 border-ochre bg-ochre/10 pl-3 text-meta text-primary">
      <span>需要你批准</span>
      <button type="button" data-testid="approval-jump-go" className="min-h-[44px] px-3 text-link underline underline-offset-2 md:min-h-8" onClick={go}>去处理</button>
    </div>
  );
}
