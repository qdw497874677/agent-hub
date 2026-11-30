import type { ComponentProps } from 'react';

// Shared ghost styling for native buttons and navigation links; anchors keep their own semantics.
export const ghostControl = 'rounded-control text-fg-muted outline-none hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-[current=page]:bg-selected aria-[current=page]:text-fg aria-expanded:bg-selected aria-expanded:text-fg';

export function GhostButton({ className, type = 'button', ...props }: ComponentProps<'button'>) {
  return <button {...props} type={type} className={`${ghostControl}${className ? ` ${className}` : ''}`} />;
}
