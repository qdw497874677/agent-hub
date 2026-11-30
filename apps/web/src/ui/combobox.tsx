import { Combobox as BaseCombobox } from '@base-ui/react/combobox';

export const InlineCombobox = BaseCombobox.Root;
export const ComboboxCollection = BaseCombobox.Collection;
export const ComboboxEmpty = BaseCombobox.Empty;
export const ComboboxGroup = BaseCombobox.Group;
export const ComboboxGroupLabel = BaseCombobox.GroupLabel;

export function ComboboxInput({ className = '', ...props }: BaseCombobox.Input.Props) {
  return <BaseCombobox.Input {...props}
    className={`h-[44px] min-w-0 bg-transparent text-[16px] text-primary placeholder:text-sub placeholder:text-secondary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring ${className}`} />;
}

export function ComboboxList({ className = '', ...props }: BaseCombobox.List.Props) {
  return <BaseCombobox.List {...props} tabIndex={-1}
    className={`nowheel nopan nodrag min-h-0 touch-pan-y overflow-y-auto overscroll-contain [scroll-padding:4px] [scrollbar-width:thin] ${className}`} />;
}

export function ComboboxItem({ className = '', ...props }: BaseCombobox.Item.Props) {
  return <BaseCombobox.Item {...props}
    className={`flex min-w-0 items-center rounded-control border border-transparent text-left data-[disabled]:cursor-not-allowed data-[highlighted]:border-ring data-[highlighted]:bg-selected ${className}`} />;
}
