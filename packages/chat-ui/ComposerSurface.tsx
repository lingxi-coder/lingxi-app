/** @jsxRuntime automatic */
import type { ComponentPropsWithoutRef, ReactNode } from 'react';
import './composer-surface.css';

type DivProps = ComponentPropsWithoutRef<'div'>;

export function ComposerSurface({ className, ...props }: DivProps) {
  return <div {...props} className={className ? `composer-surface ${className}` : 'composer-surface'} />;
}

export function ComposerEditor({ children }: { children: ReactNode }) {
  return <div className="composer-input-view">{children}</div>;
}

export function ComposerToolbar({ children }: { children: ReactNode }) {
  return <div className="composer-toolbar">{children}</div>;
}

export function ComposerActionIcon({ action }: { action: 'send' | 'stop' }) {
  return (
    <svg className="composer-action-icon" data-action={action} aria-hidden="true" width="32" height="32" viewBox="0 0 26 26">
      {action === 'send'
        ? <path d="M13 18.5v-11m-4.5 4.5L13 7.5l4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        : <rect x="9" y="9" width="8" height="8" rx="1" fill="currentColor" />}
    </svg>
  );
}

export function ComposerImageThumbnail({ src }: { src: string }) {
  return <img className="composer-image-thumbnail" src={src} alt="" draggable={false} />;
}
