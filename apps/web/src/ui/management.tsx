import type { ReactNode } from 'react';

export const sectionLabel = 'text-sub font-semibold text-fg';
export const fieldSurface = 'rounded-control border border-hair bg-card text-fg outline-none transition-colors focus-within:border-ring focus-within:ring-1 focus-within:ring-ring';
export const managementField = `${fieldSurface} min-h-[44px] max-w-full px-2.5 py-1.5 text-[16px] placeholder:text-fg-faint disabled:opacity-60 md:pointer-fine:min-h-[32px] md:pointer-fine:text-body`;
export const managementAction = 'inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-control border border-hair px-2.5 py-1 text-meta text-fg-muted outline-none hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-40 md:pointer-fine:min-h-[30px]';
export const managementDanger = `${managementAction} hover:border-rust hover:text-rust`;
export const managementPrimary = 'inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-control bg-action px-3 py-1.5 text-sub font-medium text-action-fg outline-none hover:bg-action/90 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-40 md:pointer-fine:min-h-[34px]';
export const managementRow = 'min-w-0 border-b border-hair px-3 py-2.5 last:border-b-0 md:px-4';

export function ManagementSection({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="mb-5 min-w-0 last:mb-0 md:mb-6">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 className={sectionLabel}>{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

export function ManagementPanel({ children }: { children: ReactNode }) {
  return <div className="min-w-0 rounded-control border border-hair bg-panel">{children}</div>;
}

export function ManagementStatus({ text, state = 'empty' }: { text: string; state?: 'empty' | 'loading' | 'error' }) {
  return (
    <p role={state === 'error' ? 'alert' : state === 'loading' ? 'status' : undefined} className={`px-3 py-3 text-sub md:px-4 ${state === 'error' ? 'text-rust' : 'text-fg-muted'}`}>
      {text}
    </p>
  );
}
