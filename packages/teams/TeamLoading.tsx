import { ChatPageHeading } from './ChatTopbar';
import { useTeamsText } from './i18n.js';
import type { TeamsSnapshot } from './workspace.js';

/** A cached list is usable immediately. A settled offline connection can offer recovery. */
export function teamLoadingState(snapshot: TeamsSnapshot) {
  if (snapshot.directoryDuringRefresh || (snapshot.teamPreview && snapshot.conversations.length)) return;
  if (snapshot.loading) return snapshot.teamPreview ? 'tw_sidebar_opening_team' : 'tw_sidebar_loading_teams';
  if (snapshot.loadError || snapshot.messagingError || snapshot.conversations.length) return;
  if (!snapshot.team && snapshot.teams.length) return 'tw_sidebar_opening_team';
  if (snapshot.team && snapshot.messagingConnecting) return 'tw_sidebar_loading_conversations';
}

export function teamHeading(snapshot: TeamsSnapshot) {
  const preview = snapshot.teamPreview;
  return snapshot.team ?? preview?.teams.find(item => item.id === preview.selectedTeamId);
}

/** Keep the title and progress label steady while the Desktop workspace and conversation view start up. */
export function TeamLoadingFallback({ locale, snapshot }: { locale: string; snapshot?: TeamsSnapshot }) {
  const t = useTeamsText(locale);
  const heading = snapshot && teamHeading(snapshot);
  return <><ChatPageHeading title={heading?.name ?? t('teams_title')} /><TeamLoading label={t(heading ? 'tw_sidebar_opening_team' : 'tw_sidebar_loading_teams')} /></>;
}

export function TeamLoading({ label }: { label: string }) {
  return <section className="tw-scope tw-conv tw-conv-empty">
    <div className="tw-loading" role="status">
      <svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2.75" strokeLinecap="round">
        {Array.from({ length: 8 }, (_, i) =>
          <path key={i} d="M12 2v4" transform={`rotate(${i * 45} 12 12)`} opacity={(i + 2) / 9} />)}
      </svg>
      {label}
    </div>
  </section>;
}
