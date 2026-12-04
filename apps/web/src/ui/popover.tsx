import { Popover as BasePopover } from '@base-ui/react/popover';

/** Anchored surface inside a Popover.Portal. */
export function PopoverContent({ children, className = '', ...props }: BasePopover.Popup.Props) {
  return <BasePopover.Positioner positionMethod="fixed" side="top" align="start" sideOffset={6} collisionPadding={8}
    collisionAvoidance={{ side: 'flip', align: 'shift', fallbackAxisSide: 'none' }}
    className="z-[71] max-w-[var(--available-width)] data-[anchor-hidden]:invisible">
    <BasePopover.Popup {...props} className={`max-h-[var(--available-height)] origin-(--transform-origin) rounded-overlay border border-border glass-overlay text-primary shadow-overlay outline-none motion-safe:transition-opacity motion-safe:duration-100 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0 ${className}`}>
      {children}
    </BasePopover.Popup>
  </BasePopover.Positioner>;
}
