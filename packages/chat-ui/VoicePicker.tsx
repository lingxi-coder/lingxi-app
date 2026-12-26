/** @jsxRuntime automatic */
import { Children, isValidElement, type ComponentPropsWithoutRef, type ReactNode } from 'react';

type VoicePickerProps = Pick<ComponentPropsWithoutRef<'select'>, 'aria-label' | 'aria-describedby' | 'disabled' | 'onChange' | 'children'> & {
  value: string | number;
};

/** Keep the native menu and keyboard behavior. Its selected option can wrap in the row. */
export function VoicePicker({ children, ...props }: VoicePickerProps) {
  let label: ReactNode;
  Children.forEach(children, option => {
    if (isValidElement<{ value: string | number; children: ReactNode }>(option)
      && option.type === 'option' && String(option.props.value) === String(props.value)) {
      label = option.props.children;
    }
  });
  return (
    <span className="voice-picker">
      <span aria-hidden="true">{label ?? props.value}</span>
      <svg aria-hidden="true" width="14" height="16" viewBox="0 0 14 16" fill="none" stroke="currentColor"
        strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6">
        <path d="m3.5 6 3.5-3.5L10.5 6m-7 4 3.5 3.5 3.5-3.5" />
      </svg>
      <select {...props}>
        {/* Keep a stale selection in sync with the native menu until the user picks a replacement. */}
        {label == null && <option value={props.value} disabled>{props.value}</option>}
        {children}
      </select>
    </span>
  );
}
