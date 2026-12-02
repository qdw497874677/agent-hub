import { Button } from '@base-ui/react/button';
import type { ComponentProps, ReactNode } from 'react';
import { managementAction, managementField, managementPrimary } from './management.tsx';

// Native selects keep their OS picker inside the existing modal host.
export const launchField = `${managementField} w-full`;

export function LaunchSection({ title, children, className = '' }: { title: string; children: ReactNode; className?: string }) {
  return <section className={`min-w-0 rounded-control border border-hair bg-panel p-3 ${className}`}>
    <h2 className="mb-2 text-sub font-semibold text-primary">{title}</h2>
    {children}
  </section>;
}

export function LaunchButton({ primary = false, className = '', disabled, tabIndex, ...props }: ComponentProps<typeof Button> & { primary?: boolean }) {
  // The legacy modal's focus-order selector includes explicit tabindex values;
  // Base UI otherwise gives even native disabled buttons tabindex=0.
  return <Button type="button" className={`${primary ? managementPrimary : managementAction} ${className}`} {...props} disabled={disabled} tabIndex={disabled ? -1 : tabIndex} />;
}
