import type { ReactNode } from 'react';
import { botScopeNarrowed, effectiveBotScope } from './bot-scope.js';
import { BotScopeSummary } from './BotScopeSummary';
import { delegatesTo, delegationAccepts } from './delegation.js';
import { sharedBotUsable, type SharedBotCard } from './execution.js';
import { intlTag, useTeamsText } from './i18n.js';
import type { TeamConversation } from './messages.js';

export function BotChatInfo({ bot, bots, conversation, locale, busy, onExample, children }: {
  bot: SharedBotCard; bots: readonly SharedBotCard[]; conversation: TeamConversation; locale: string;
  children: ReactNode; busy: boolean; onExample?(example: string): void;
}) {
  const t = useTeamsText(locale);
  const usable = effectiveBotScope(bot.scope, conversation.botScopes?.[bot.sharedBotId]);
  const accepts = delegationAccepts(bot, bots), asks = delegatesTo(bot, bots);
  const unknown = t('chat_status_unknown');
  const support = (value?: boolean) => value === undefined ? unknown : t(value ? 'teams_bot_supported' : 'teams_bot_not_supported');
  const reset = new Date(bot.quotaResetsAt ?? NaN);
  const localTime = Number.isFinite(reset.getTime()) && new Intl.DateTimeFormat(intlTag(locale), {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  }).format(reset);
  return <>
    {bot.description && bot.description !== conversation.description && <p className="tw-profile-description">{bot.description}</p>}
    {onExample && !!bot.examples?.length && <section className="tw-bot-prompts">
      <h3>{t('tw_bot_chat_try')}</h3>
      <p>{t('teams_bot_examples_hint')}</p>
      {bot.examples.slice(0, 3).map((example, index) =>
        <button type="button" key={index} disabled={busy || !sharedBotUsable(bot)} onClick={() => onExample(example)}>{example}</button>)}
    </section>}
    <section className="tw-bot-allowance">
      <h3>{t('tw_bot_chat_remaining')}</h3>
      <strong>{bot.dailyRemaining ?? unknown}</strong>
      <p>{t('tw_bot_chat_quota')}</p>
      <p>{t('teams_bot_resets')} {localTime ? <time dateTime={reset.toISOString()} title={reset.toUTCString()}>{localTime}</time> : unknown}</p>
    </section>
    {children}
    <section>
      <h3>{t('tw_bot_chat_capabilities')}</h3>
      <dl>
        <div><dt>{t('tw_bot_chat_resume')}</dt><dd>{support(bot.capabilities?.durableWait)}</dd></div>
        <div><dt>{t('tw_bot_chat_write')}</dt><dd>{support(bot.capabilities?.writeOperations)}</dd></div>
      </dl>
    </section>
    <section>
      <h3>{t('tw_bot_chat_access')}</h3>
      <BotScopeSummary scope={usable} limited={botScopeNarrowed(bot.scope, usable)} locale={locale} />
    </section>
    {bot.state === 'published' && <section>
      <h3>{t('tw_bot_chat_collaboration')}</h3>
      <dl>
        <div><dt>{t('tw_bot_chat_from')}</dt><dd>{accepts.mode === 'team_bots' ? t('teams_bot_accepts_team') :
          accepts.mode === 'listed' ? accepts.names.join(', ') : t('teams_bot_accepts_none')}</dd></div>
        <div><dt>{t('tw_bot_chat_to')}</dt><dd>{asks.length ? asks.join(', ') : t('teams_bot_accepts_none')}</dd></div>
      </dl>
      {(accepts.mode !== 'none' || asks.length > 0) && <p>{t('tw_bot_chat_handoff')}</p>}
    </section>}
  </>;
}
