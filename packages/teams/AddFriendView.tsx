import { useCallback, useEffect, useId, useRef, useState, type ReactElement } from 'react';
import { ChatPageHeading } from './ChatTopbar';
import { friendsErrorText } from './errors.js';
import { classifyQuery, NOTE_MAX, relationAction, type LookupResult, type Proof } from './friends.js';
import type { Confirmed, FriendsWorkspace } from './friends-workspace.js';
import type { FriendsViewProps } from './FriendsSidebar';
import { Avatar, Dialog, Icon, useIsoLayoutEffect, type RenderAvatar } from './ui';
import { teamsText, useTeamsText } from './i18n.js';

export const nowFriends = (name: string, locale: string): string => teamsText(locale)('friends_now_friends_fmt', name);
export const requestSentTo = (name: string, locale: string): string => teamsText(locale)('friends_request_sent_to_fmt', name);

/**
 * The result of a lookup (D6): the person and the one action their relation allows. Adding sends the note (never for a
 * link) and asks `onDone` to take over once the request is sent or the friendship made.
 */
export function LookupCard({ workspace, locale, proof, result, renderAvatar, onDone, onConfirmingChange, stillActive }: {
  workspace: FriendsWorkspace; locale: string; proof: Proof; result: LookupResult; renderAvatar?: RenderAvatar;
  /** The confirmation went through (`done`), or the chat of a friend was opened (nothing). */
  onDone(done?: Exclude<Confirmed, { error: string }>): void;
  onConfirmingChange?(confirming: boolean): void;
  stillActive?(): boolean;
}): ReactElement {
  const t = useTeamsText(locale);
  const [note, setNote] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const action = relationAction(result.relation);
  const confirm = async () => {
    setBusy(true); setError(''); onConfirmingChange?.(true);
    const outcome = await workspace.confirm(proof, result, note, stillActive);
    setBusy(false); onConfirmingChange?.(false);
    if (stillActive && !stillActive()) return;
    if ('error' in outcome) setError(outcome.error); else onDone(outcome);
  };
  return <div className="tw-lookup" role="group" aria-label={result.displayName}>
    <div className="tw-lookup-who">
      <Avatar identity={{ kind: 'user', id: result.uid, name: result.displayName }} size={40} render={renderAvatar} />
      <div className="tw-person-text"><b>{result.displayName}</b>{result.handle ? <small>@{result.handle}</small> : null}</div>
    </div>
    {action === 'add' && proof.kind !== 'code' ? <label className="tw-lookup-note">
      <span className="tw-sr">{t('friends_note_placeholder')}</span>
      <textarea rows={2} maxLength={NOTE_MAX} placeholder={t('friends_note_placeholder')} value={note} onChange={event => setNote(event.target.value)} />
    </label> : null}
    <div className="tw-lookup-actions">
      {action === 'friends' ? <>
        <span className="tw-hint">{t('friends_relation_friends')}</span>
        <button type="button" className="tw-primary" onClick={() => { workspace.openChat(result.uid); onDone(); }}>{t('friends_open_chat')}</button>
      </> : action === 'sent' ? <button type="button" disabled>{t('friends_request_sent')}</button>
        : <button type="button" className="tw-primary" disabled={busy} onClick={() => void confirm()}>{action === 'accept' ? t('friends_request_accept') : t('friends_add')}</button>}
    </div>
    {error ? <p role="alert" className="tw-error">{friendsErrorText(error, locale)}</p> : null}
  </div>;
}

export function AddFriendDialog({ onClose, ...props }: FriendsViewProps & { onClose(): void; onRequestSent(message: string): void }): ReactElement {
  const t = useTeamsText(props.locale);
  return <Dialog className="tw-friend-dialog tw-add-friend-dialog" title={t('friends_add')} closeLabel={t('common_close')} onClose={onClose}>
    <AddFriendView {...props} onOpenChat={onClose} />
  </Dialog>;
}

/** Live username search, and exact email or link lookup. */
export function AddFriendView({ workspace, snapshot, locale, renderAvatar, onOpenChat, onRequestSent }: FriendsViewProps & { onOpenChat?(): void; onRequestSent?(message: string): void }): ReactElement {
  const t = useTeamsText(locale);
  const inDialog = !!onOpenChat;
  const [text, setText] = useState('');
  const [found, setFound] = useState<{ proof: Proof; result: LookupResult }>();
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [sent, setSent] = useState('');
  const [matches, setMatches] = useState<LookupResult[]>();
  const [composing, setComposing] = useState(false);
  const [searchedHandle, setSearchedHandle] = useState<string>();
  const cooldownUntil = snapshot.handleSearchRetryUntil ?? 0;
  const [confirming, setConfirming] = useState(false);
  const headingId = useId();
  const hintId = `${headingId}-hint`;
  const input = useRef<HTMLInputElement>(null);
  const resultToFocus = useRef<string>();
  const round = useRef(0);
  const request = useRef<AbortController>();
  const focusButton = useCallback((button: HTMLButtonElement | null) => { button?.focus(); }, []);
  useEffect(() => {
    const field = input.current;
    if (!inDialog && field?.ownerDocument?.defaultView?.matchMedia?.('(pointer: fine)').matches) field.focus();
  }, [inDialog]);
  useIsoLayoutEffect(() => {
    return () => { round.current++; request.current?.abort(); };
  }, [workspace]);
  useIsoLayoutEffect(() => {
    if (sent) input.current?.focus();
  }, [sent]);
  const query = classifyQuery(text);
  const handle = query.kind === 'handle' ? query.handle.toLowerCase() : undefined;
  const edit = (value: string) => {
    setText(value);
    const next = classifyQuery(value);
    if (handle && next.kind === 'handle' && next.handle.toLowerCase() === handle) return;
    round.current++;
    request.current?.abort();
    request.current = undefined;
    resultToFocus.current = undefined;
    setFound(undefined); setMatches(undefined); setSearchedHandle(undefined);
    setBusy(false); setError(''); setSent('');
  };
  const clear = () => {
    edit('');
    input.current?.focus();
  };
  const look = useCallback(async (proof: Proof) => {
    const current = ++round.current;
    setBusy(true); setError(''); setFound(undefined); setMatches(undefined); setSent('');
    if (proof.kind === 'handle') {
      const controller = new AbortController();
      request.current?.abort();
      request.current = controller;
      setSearchedHandle(proof.handle.toLowerCase());
      const outcome = await workspace.searchHandles(proof.handle, controller.signal);
      if (request.current === controller) request.current = undefined;
      if (current !== round.current) return;
      if ('error' in outcome) {
        if (outcome.retryAfterMs) setSearchedHandle(undefined);
        else setError(outcome.error);
      } else setMatches(outcome.results);
    } else {
      const outcome = await workspace.lookup(proof);
      if (current !== round.current) return;
      if ('error' in outcome) setError(outcome.error); else setFound({ proof, result: outcome.result });
    }
    setBusy(false);
  }, [workspace]);
  useEffect(() => {
    const proof = classifyQuery(text);
    if (composing || busy || found || error || proof.kind === 'invalid') return;
    if (proof.kind === 'handle' && (cooldownUntil || searchedHandle === handle)) return;
    const current = round.current;
    const timer = setTimeout(() => {
      if (current === round.current) void look(proof);
    }, 350);
    return () => clearTimeout(timer);
  }, [text, composing, busy, found, error, cooldownUntil, searchedHandle, handle, look]);
  const showHint = query.kind === 'invalid' && !sent;
  const disableSearch = query.kind === 'invalid' || busy || confirming || (handle !== undefined && ((matches?.length ?? 0) > 0 || cooldownUntil > 0));
  const errorCode = handle && cooldownUntil ? 'RATE_LIMITED' : error;
  const noMatch = errorCode === 'NOT_FOUND' || (!found && matches?.length === 0);
  const selectionRound = round.current;
  const discovery = <div className={inDialog ? 'tw-scope tw-friends-add-page tw-friends-discovery' : 'tw-friends-discovery'}>
      <form role="search" aria-labelledby={inDialog ? undefined : headingId} aria-label={inDialog ? t('friends_search_title') : undefined}
        className="tw-friends-find" onSubmit={event => {
        event.preventDefault();
        if (!composing && !disableSearch) void look(query);
      }}>
        <Icon name="search" size={17} />
        <input ref={input} type="search" name="query" data-autofocus={inDialog ? '' : undefined} disabled={confirming} aria-label={t('friends_search_title')}
          aria-describedby={showHint ? hintId : undefined} placeholder={t('friends_search_placeholder')}
          autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} enterKeyHint="search"
          value={text} onChange={event => { if (!confirming) edit(event.target.value); }}
          onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
          onKeyDown={event => {
            if (event.key !== 'Escape' || !text || confirming || composing || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            clear();
          }} />
        {text ? <button type="button" className="tw-icon-btn tw-friend-search-clear" disabled={confirming}
          aria-label={t('friends_search_clear')} title={t('friends_search_clear')} onClick={clear}><Icon name="x" size={14} /></button> : null}
      </form>
      {showHint ? <p id={hintId} className={inDialog && (!text || composing) ? 'tw-sr' : 'tw-hint tw-friend-search-hint'}>{t('friends_search_hint')}</p> : null}
      <div role="status" aria-atomic="true" className="tw-friend-search-status">
        {noMatch ? <div className="tw-friend-no-match">
          <span className="tw-friend-no-match-icon"><Icon name="search" size={22} /></span>
          {handle ? <strong dir="auto">@{handle}</strong> : null}
          <p>{t('friends_error_not_found')}</p>
        </div> : null}
        {!noMatch && !sent && (found || matches?.length) ? <span className="tw-sr">
          {found ? found.result.displayName : t('chat_result_matches_found_label', matches?.length ?? 0)}
        </span> : null}
        {sent ? <p><Icon name="check" size={17} />{sent}</p> : null}
      </div>
      {busy ? <div role="progressbar" aria-label={t('teams_loading')} className="tw-friend-search-progress">
        <Icon name="spinner" size={16} />{t('teams_loading')}
      </div> : null}
      {errorCode && !noMatch ? <p role="alert" className="tw-error tw-friend-search-error">{friendsErrorText(errorCode, locale)}</p> : null}
      {!found && matches?.length ? <ul className="tw-friend-results" aria-label={t('friends_search_title')}>
        {matches.map(result => {
          const { handle } = result;
          if (!handle) return null;
          return <li key={result.uid}><button type="button" className="tw-lookup-who"
            ref={resultToFocus.current === result.uid ? focusButton : undefined}
            onClick={() => {
              resultToFocus.current = result.uid;
              setFound({ proof: { kind: 'handle', handle, expectedUid: result.uid }, result });
            }}>
            <Avatar identity={{ kind: 'user', id: result.uid, name: result.displayName }} size={32} render={renderAvatar} />
            <span className="tw-person-text"><b>{result.displayName}</b><small>@{handle}</small></span>
            <Icon name="chevronRight" size={16} />
          </button></li>;
        })}
      </ul> : null}
      {found ? <>
        {matches ? <button ref={focusButton} type="button" className="tw-friend-search-back" disabled={confirming} onClick={() => setFound(undefined)}>
          <Icon name="chevronLeft" size={14} />{t('friends_search_back')}
        </button> : null}
        <LookupCard key={found.result.uid} workspace={workspace} locale={locale} proof={found.proof} result={found.result} renderAvatar={renderAvatar}
          stillActive={() => selectionRound === round.current}
          onConfirmingChange={value => { if (selectionRound === round.current) setConfirming(value); }}
          onDone={done => {
            if (selectionRound !== round.current) return;
            edit('');
            if (done?.done === 'sent') (onRequestSent ?? setSent)(requestSentTo(done.name, locale));
            else onOpenChat?.();
          }} />
      </> : null}
    </div>;
  return inDialog ? discovery : <section className="tw-scope tw-friends-page tw-friends-add-page" aria-labelledby={headingId}>
    <ChatPageHeading id={headingId} title={t('friends_search_title')} />
    {discovery}
  </section>;
}
