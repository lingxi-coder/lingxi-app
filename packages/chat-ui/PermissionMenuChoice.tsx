/** @jsxRuntime automatic */
import type { ComponentPropsWithoutRef, ReactNode } from 'react';
import './permission-menu.css';

interface PermissionMenuChoiceProps extends Omit<ComponentPropsWithoutRef<'button'>, 'children'> {
  label: string;
  description: string;
  icon: ReactNode;
  check: ReactNode;
  selected: boolean;
  danger?: boolean;
}

/** The permission row shared by the Desktop and remote composer. */
export function PermissionMenuChoice({ label, description, icon, check, selected, danger, className, ...button }: PermissionMenuChoiceProps) {
  return (
    <button {...button} type="button" role="menuitemradio" aria-checked={selected} data-danger={danger || undefined}
      className={['composer-permission-choice', className].filter(Boolean).join(' ')}>
      <span className="composer-permission-icon">{icon}</span>
      <span className="composer-permission-copy">
        <strong>{label}</strong>
        <small>{description}</small>
      </span>
      {selected ? check : null}
    </button>
  );
}
