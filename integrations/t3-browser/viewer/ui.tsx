import { useEffect, useState, type ComponentProps, type ReactNode } from 'react';
import { mFallback } from './messages.ts';
export { msg } from './messages.ts';
export const m = mFallback;
export const useGT = () => m;
export const useMessages = () => m;
export const T = ({ children }: { children: ReactNode }) => typeof children === 'string' ? m(children) : children;
export const cn = (...values: (string | undefined | false)[]) => values.filter(Boolean).join(' ');
export function Button({ variant: _variant, size: _size, ...props }: ComponentProps<'button'> & {variant?: string; size?: string}) {
  return <button type="button" {...props} />;
}
export function Input(props: ComponentProps<'input'>) { return <input {...props} />; }
export function AgentCursorMark({ left, top, sequence }: { left: number; top: number; phase: string; sequence: number; controller: string }) {
  const [active, setActive] = useState(true);
  useEffect(() => { setActive(true); const timer = setTimeout(() => setActive(false), 700); return () => clearTimeout(timer); }, [sequence]);
  return <span aria-hidden style={{position:'absolute', left, top, pointerEvents:'none', opacity: active ? 1 : .35, color:'#326cff'}}>➤</span>;
}
export const thrownErrorMessage = (error: unknown, _resolve: typeof m) => error instanceof Error ? error.message : null;
// The embedding host handles notices, including user-gesture actions such as Save.
export const toastManager = {
  add(notice: { type: string; title: string; description?: string; actionProps?: { children: string; onClick: () => void } }) {
    const id = crypto.randomUUID();
    window.dispatchEvent(new CustomEvent('t3-viewer-notice', { detail: { id, ...notice } }));
    return id;
  },
  close(id: string) { window.dispatchEvent(new CustomEvent('t3-viewer-notice-close', { detail: { id } })); },
};
