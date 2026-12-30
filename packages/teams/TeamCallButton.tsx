import { useEffect, useRef, useState } from 'react';
import { useTeamsText } from './i18n';
import type { TeamCall, CallView } from './team-call';
import type { TeamsApi, VoiceAdmission } from './index';

let callModule: Promise<typeof import('./team-call')> | undefined;
function loadTeamCall() {
  return callModule ??= import('./team-call').catch(error => {
    callModule = undefined;
    throw error;
  });
}

export function TeamCallButton({
  api,
  locale,
  title,
  scope,
}: {
  api: TeamsApi;
  locale: string;
  title: string;
  scope: Omit<Extract<VoiceAdmission, { action: 'joinRoom' }>, 'action'>;
}) {
  const t = useTeamsText(locale);
  const dialog = useRef<HTMLDialogElement>(null);
  const call = useRef<TeamCall>();
  const joining = useRef<symbol>();
  const [state, setState] = useState<CallView>();
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    let active = true;
    setAvailable(false);
    setState(undefined);
    void api
      .teamVoice?.({ action: 'capabilities' })
      .then((value) => {
        if (active) setAvailable('rooms' in value && value.rooms);
      })
      .catch(() => {});
    const hidden = () => {
      if (!document.hidden) return;
      if (joining.current) {
        joining.current = undefined;
        setState({ phase: 'ended' });
      }
      call.current?.stop();
    };
    document.addEventListener('visibilitychange', hidden);
    return () => {
      active = false;
      joining.current = undefined;
      document.removeEventListener('visibilitychange', hidden);
      call.current?.stop();
      call.current = undefined;
    };
  }, [api]);
  if (!available) return null;
  async function join() {
    if (!api.teamVoice || call.current || joining.current || document.hidden) return;
    const attempt = joining.current = Symbol();
    setState({ phase: 'connecting' });
    try {
      const { TeamCall } = await loadTeamCall();
      if (joining.current !== attempt) return;
      if (document.hidden) {
        setState({ phase: 'ended' });
        return;
      }
      const client = new TeamCall((next) => {
        if (call.current === client) setState(next);
      }, api.roomSocket);
      call.current = client;
      void client.start(() => api.teamVoice!({ action: 'joinRoom', ...scope }));
    } catch {
      if (joining.current === attempt) setState({ phase: 'ended', denied: true });
    } finally {
      if (joining.current === attempt) joining.current = undefined;
    }
  }
  function leave() {
    if (joining.current || !state || state.phase === 'ended') {
      joining.current = undefined;
      dialog.current?.close();
      call.current = undefined;
      setState(undefined);
    } else call.current?.stop();
  }
  const live = state?.phase === 'listening' || state?.phase === 'muted';
  const status =
    state &&
    {
      connecting: t('teams_speech_connecting'),
      take: t('teams_speech_take'),
      waiting: t('teams_speech_pending_move'),
      listening: t('teams_speech_listening'),
      muted: t('teams_speech_muted'),
      stopping: t('teams_speech_stopping'),
      unconfirmed: t('teams_speech_unconfirmed'),
      ended: t('teams_speech_ended'),
    }[state.phase];
  return (
    <>
      <button type="button" className="tw-link" onClick={() => dialog.current?.showModal()}>
        {t('teams_room_title')}
      </button>
      <dialog
        className="tw-voice-room"
        ref={dialog}
        aria-label={t('teams_room_title')}
        onCancel={(event) => {
          event.preventDefault();
          leave();
        }}
      >
        <header>
          <strong>{title}</strong>
          <span role="status">{status}</span>
        </header>
        {!state && <p>{t('teams_room_privacy')}</p>}
        {state?.denied && <p role="alert">{t('teams_room_blocked')}</p>}
        {live && state?.state && (
          <>
            <h3>
              {t('teams_room_people')} · {state.state.members.length}
            </h3>
            <div className="tw-voice-members">
              {state.state.members.map((member, i) => (
                <span key={i}>
                  {member.name}
                  {member.muted ? ' · ' + t('teams_speech_muted') : ''}
                </span>
              ))}
            </div>
            {state.state.bots.map((bot) => {
              const grant = bot.consent;
              const choose = (scope: 'text' | 'raw', allow: boolean) =>
                call.current?.control({ action: 'consent', scope, bot: bot.id, version: grant?.version, allow });
              return (
                <section key={bot.id}>
                  <strong>{bot.name}</strong>
                  {grant ? (
                    <>
                      <p role="status">
                        {bot.speaking
                          ? t('teams_speech_speaking')
                          : grant.raw
                            ? t('teams_room_original')
                            : grant.listening
                              ? t('teams_room_live')
                              : t('teams_room_waiting')}{' '}
                        · {grant.agreed}/{grant.total}
                      </p>
                      <button onClick={() => choose('text', !grant.mine)}>
                        {t(grant.mine ? 'teams_room_revoke' : 'teams_room_allow')}
                      </button>
                      {grant.listening && bot.rawAvailable && (
                        <button onClick={() => choose('raw', !grant.rawMine)}>
                          {t(grant.rawMine ? 'teams_room_no_raw' : 'teams_room_raw')} · {grant.rawAgreed}/{grant.total}
                        </button>
                      )}
                      {grant.canRemove && (
                        <button onClick={() => call.current?.control({ action: 'remove', bot: bot.id })}>
                          {t('teams_room_remove')}
                        </button>
                      )}
                    </>
                  ) : (
                    bot.invite && (
                      <button onClick={() => call.current?.control({ action: 'invite', bot: bot.id })}>
                        {t('teams_room_invite')}
                      </button>
                    )
                  )}
                </section>
              );
            })}
          </>
        )}
        {live && state?.offer && (
          <section>
            <strong>
              {t('teams_speech_move_hint')} · {state.offer.platform}
            </strong>
            <button onClick={() => call.current?.control({ action: 'transfer', request: state.offer?.request })}>
              {t('teams_speech_move')}
            </button>
            <button onClick={() => call.current?.control({ action: 'decline', request: state.offer?.request })}>
              {t('common_cancel')}
            </button>
          </section>
        )}
        <footer>
          {state?.phase === 'take' && (
            <button onClick={() => call.current?.control({ action: 'take' })}>{t('teams_speech_take')}</button>
          )}
          {!state && <button onClick={join}>{t('teams_room_join')}</button>}
          {live && (
            <button onClick={() => call.current?.mute(state?.phase !== 'muted')}>
              {t(state?.phase === 'muted' ? 'teams_speech_unmute' : 'teams_speech_mute')}
            </button>
          )}
          {live && state?.state?.bots.some((b) => b.speaking) && (
            <button onClick={() => call.current?.control({ action: 'interrupt' })}>
              {t('teams_speech_interrupt')}
            </button>
          )}
          {state?.phase === 'unconfirmed' && state.localClosed && (
            <button onClick={() => dialog.current?.close()}>{t('common_close')}</button>
          )}
          <button
            className="tw-voice-end"
            data-hangup={!!state && state.phase !== 'ended' && state.phase !== 'unconfirmed'}
            onClick={leave}
            disabled={state?.phase === 'stopping'}
          >
            {t(
              !state || state.phase === 'ended'
                ? 'common_close'
                : state.phase === 'unconfirmed'
                  ? 'common_retry'
                  : 'teams_speech_hangup',
            )}
          </button>
        </footer>
      </dialog>
    </>
  );
}
