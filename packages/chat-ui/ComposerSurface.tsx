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

export function ComposerActionIcon({ action }: { action: 'voice' | 'send' | 'stop' }) {
  return (
    <svg className="composer-action-icon" data-action={action} aria-hidden="true" width="32" height="32" viewBox="0 0 32 32">
      {action === 'voice' && <path d="M10 14v4 M14 10v12 M18 12v8 M22 14.5v3" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />}
      {action === 'send' && <path d="M16 22V10m-5.25 5.25L16 10l5.25 5.25" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />}
      {action === 'stop' && <rect x="11" y="11" width="10" height="10" rx="1.5" fill="currentColor" />}
    </svg>
  );
}

export function ComposerImageThumbnail({ src }: { src: string }) {
  return <img className="composer-image-thumbnail" src={src} alt="" draggable={false} />;
}
