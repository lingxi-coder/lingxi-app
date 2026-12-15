import { useMemo } from 'react';
import type { RemoteSessionSummary } from '@lingxi/bridge-client/remote';
import type { Locale } from '../utils/locale';
import { knownBots, type RemoteClient } from './remoteClient';
import { t, type StringKey } from './strings';
import { useStore } from './useStore';

const STATUS: Record<RemoteSessionSummary['status'], StringKey> = {
  running: 'statusRunning',
  requires_action: 'statusRequiresAction',
  idle: 'statusIdle',
  dormant: 'statusDormant',
};

const ACTION: Record<NonNullable<RemoteSessionSummary['pending_action']>, StringKey> = {
  permission: 'needsPermission',
  question: 'needsQuestion',
  computer_access: 'needsComputerAccess',
};

interface SessionListProps {
  locale: Locale;
  client: RemoteClient;
  currentSession?: string;
  botId?: string;
  onOpen(sessionId: string): void;
}

export function SessionList({ locale, client, currentSession, botId, onOpen }: SessionListProps) {
  const state = useStore(client)!;
  const activeBot = botId ?? (currentSession === undefined ? undefined : client.botOfThread(currentSession));
  const bot = knownBots(state).find(entry => entry.bot_id === activeBot);
  const botThreads = useMemo(() => bot ? client.botThreads(bot.bot_id) : null, [client, bot?.bot_id]);
  const threads = useStore(botThreads)?.threads;
  const rows = (sessions: readonly RemoteSessionSummary[]) => sessions.map(session => (
    <SessionRow key={session.session_id} locale={locale} session={session}
      current={session.session_id === currentSession} onOpen={onOpen} />
  ));
  return (
    <div className="rc-device-sessions">
      <section aria-label={t(locale, 'sharedSessions')}>
        <h3>{t(locale, 'sharedSessions')}</h3>
        {state.sessions === undefined && <p className="rc-note" role="status">{t(locale, 'loading')}</p>}
        {state.sessions?.length === 0 && <div role="status" className="rc-session-empty">
          <p className="rc-note">{t(locale, 'noSessions')}</p>
          <p>{t(locale, 'noSessionsHelp')}</p>
        </div>}
        {state.sessions?.length ? <ul className="rc-list">{rows(state.sessions)}</ul> : null}
      </section>
      {bot && threads?.length ? (
        <section aria-label={bot.name}>
          <h3 title={bot.name}>{bot.name}</h3>
          <ul className="rc-list">{rows(threads)}</ul>
        </section>
      ) : null}
    </div>
  );
}

/** One session in a list; a Bot's chats are listed with it too. */
export function SessionRow({ locale, session, current = false, onOpen }: { locale: Locale; session: RemoteSessionSummary; current?: boolean; onOpen(sessionId: string): void }) {
  return (
    <li>
      <button type="button" className="rc-row rc-row-button" aria-current={current ? 'page' : undefined}
        onClick={() => { if (!current) onOpen(session.session_id); }}>
        <span className="rc-row-main">
          <strong>{session.title || t(locale, 'untitled')}</strong>
          <span className="rc-row-sub">
            {session.project_label}
            {session.model ? ` · ${session.model}` : ''}
          </span>
          {session.pending_action ? <span className="rc-pending-tag">{t(locale, ACTION[session.pending_action] ?? 'needsPermission')}</span> : null}
        </span>
        <span className={`rc-status rc-status-${session.status}`}>{t(locale, STATUS[session.status] ?? 'statusIdle')}</span>
      </button>
    </li>
  );
}
