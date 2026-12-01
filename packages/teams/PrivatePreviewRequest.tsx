import { useEffect, useId, useRef, useState, type FormEvent, type ReactElement } from 'react';
import { useTeamsText } from './i18n.js';
import type { TeamsApi } from './index.js';
import type { PrivateSourceOffer, TeamDataScope } from './lingxi-data.js';

export function PrivatePreviewRequest({ api, scope, locale, request }: {
  api: TeamsApi; scope: TeamDataScope; locale: string; request(value: PrivateSourceOffer): Promise<boolean>;
}): ReactElement | null {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [offers, setOffers] = useState<PrivateSourceOffer[]>([]);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState(false);
  const { teamId, generation, conversationId } = scope;
  const t = useTeamsText(locale);
  const title = t('tw_private_preview_request');

  useEffect(() => {
    if (!api.data) return;
    let current = true;
    void api.data<{ sources: PrivateSourceOffer[] }>({
      scope: { kind: 'team', teamId, generation, conversationId }, command: { action: 'privateSourceOffers' },
    }).then(result => { if (current) setOffers(result.sources); }, () => { if (current) setOffers([]); });
    return () => { current = false; };
  }, [api, teamId, generation, conversationId]);

  if (!offers.length) return null;

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const index = Number(new FormData(event.currentTarget).get('source'));
    const offer = offers[index];
    if (!offer) return;
    setWorking(true); setError(false);
    void request(offer).then(sent => {
      if (sent) dialog.current?.close();
      else setError(true);
    }, () => setError(true)).finally(() => setWorking(false));
  }

  return <>
    <button type="button" className="tw-head-action" onClick={() => { setError(false); dialog.current?.showModal(); }}>{title}</button>
    <dialog className="tw-dialog tw-data-record" ref={dialog} aria-labelledby={titleId}>
      <div className="tw-dialog-panel tw-data-workspace">
        <h2 id={titleId}>{title}</h2>
        <form method="post" onSubmit={submit}>
          <label>{t('tw_private_preview_source_bot')}<select name="source" disabled={working}>
            {offers.map((offer, index) => <option key={offer.source + ':' + offer.sharedBotId} value={index}>{offer.name} · {offer.botName}</option>)}
          </select></label>
          <p>{t('tw_private_preview_scope_note')}</p>
          {error && <p role="alert">{t('tw_private_preview_error')}</p>}
          <button type="submit" disabled={working}>{title}</button>
        </form>
        <form method="dialog"><button type="submit" disabled={working}>{t('common_cancel')}</button></form>
      </div>
    </dialog>
  </>;
}
