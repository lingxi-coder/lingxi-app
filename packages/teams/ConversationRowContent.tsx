import type { ReactNode } from 'react';

export const conversationAvatarSize = 56;

/** Contents only. The host owns selection, menus, keyboard navigation and the list's scroll position. */
export function ConversationRowContent({ avatar, title, time, dateTime, byline, preview, badges, attention }: {
  avatar: ReactNode; title: string; time?: string; dateTime?: string | null;
  byline?: string; preview: string; badges?: ReactNode; attention?: boolean;
}) {
  return <>
    <span className="tw-row-lead" aria-hidden="true">{avatar}</span>
    <span className="tw-row-text">
      <span className="tw-row-top">
        <strong className="tw-row-title">{title}</strong>
        {time && <time className="tw-row-time" dateTime={dateTime ?? undefined}>{time}</time>}
      </span>
      <span className="tw-row-bottom">
        <span className="tw-row-excerpt">
          {byline && <span className="tw-row-byline">{byline}</span>}
          <span className="tw-row-preview" data-attention={attention || undefined}>{preview}</span>
        </span>
        {badges}
      </span>
    </span>
  </>;
}
