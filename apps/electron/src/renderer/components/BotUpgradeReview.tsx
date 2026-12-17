import { tr } from '../i18n/locale';
import { useState } from 'react';
import type { BotUpgradeFile, BotUpgradePlan } from '../../shared/botMarket';

export type BotUpgradeChoices = Record<string, 'mine' | 'theirs'>;

/** What a file of the plan is called and what happens to it, as the owner reads it. */
export function upgradeFileLine(file: BotUpgradeFile): string {
  const what = file.kind === 'role' ? tr('bots_upgrade_role') : tr('bots_upgrade_skill', file.name);
  switch (file.state) {
    case 'update': return tr('bots_upgrade_update', what);
    case 'add': return tr('bots_upgrade_add', what);
    case 'remove': return tr('bots_upgrade_remove', what);
    case 'kept': return tr('bots_upgrade_kept', what);
    case 'conflict': return tr('bots_upgrade_conflict', what);
  }
}

/** Whether the plan can be carried out with these answers: a choice for every conflict, and agreement where the release reads more. */
export function upgradeReady(
  plan: BotUpgradePlan,
  choices: BotUpgradeChoices,
  approved: boolean,
): boolean {
  return (
    plan.files.every((f) => f.state !== 'conflict' || choices[f.key] !== undefined) &&
    (!plan.expands || approved)
  );
}

/**
 * The review of a newer release of an installed Bot. Nothing is changed by looking. The owner chooses for each file both
 * sides changed, agrees to anything the release would read in addition, and then updates, or closes the review and the
 * Bot stays as it is.
 */
export function BotUpgradeReview({
  plan,
  busy,
  onUpgrade,
  onDecline,
}: {
  plan: BotUpgradePlan;
  busy: boolean;
  onUpgrade(choices: BotUpgradeChoices, approveAccess: boolean): void;
  onDecline(): void;
}) {
  const [choices, setChoices] = useState<BotUpgradeChoices>({});
  const [approved, setApproved] = useState(false);
  const text = (value: string | null | undefined) =>
    value === null || value === undefined ? tr('bots_upgrade_absent') : value;
  return (
    <section className="bots-panel" aria-label={tr('bots_upgrade_release')}>
      <h3>
        {tr('bots_upgrade_available', plan.to.version, plan.from.version)}
      </h3>
      {plan.files.length === 0 ? (
        <p className="bots-hint">{tr('bots_upgrade_same')}</p>
      ) : (
        <ul className="bots-hint-list">
          {plan.files.map((file) => (
            <li key={file.key}>
              {upgradeFileLine(file)}
              {file.state === 'conflict' ? (
                <fieldset className="bots-fields" disabled={busy}>
                  <label>
                    <input
                      type="radio"
                      name={`upgrade-${file.key}`}
                      checked={choices[file.key] === 'mine'}
                      onChange={() => setChoices({ ...choices, [file.key]: 'mine' })}
                    />{' '}
                    {tr('bots_upgrade_mine')}
                  </label>
                  <pre className="bots-hint">{text(file.mine)}</pre>
                  <label>
                    <input
                      type="radio"
                      name={`upgrade-${file.key}`}
                      checked={choices[file.key] === 'theirs'}
                      onChange={() => setChoices({ ...choices, [file.key]: 'theirs' })}
                    />{' '}
                    {tr('bots_upgrade_theirs')}
                  </label>
                  <pre className="bots-hint">{text(file.theirs)}</pre>
                </fieldset>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {plan.license ? (
        <p className="bots-hint">
          {tr('bots_upgrade_license', plan.license.from, plan.license.to)}
        </p>
      ) : null}
      {plan.tools.removed.length || plan.resources.removed.length ? (
        <p className="bots-hint">
          {tr('bots_upgrade_removed', [...plan.tools.removed, ...plan.resources.removed].join(', '))}
        </p>
      ) : null}
      {plan.resources.nowRequired.length ? (
        <p className="bots-hint">
          {tr('bots_upgrade_required', plan.resources.nowRequired.join(', '))}
        </p>
      ) : null}
      {plan.expands ? (
        <label className="bots-field">
          <span>
            {tr('bots_upgrade_expands', [...plan.tools.added, ...plan.resources.added].join(', '))}
          </span>
          <span>
            <input
              type="checkbox"
              checked={approved}
              disabled={busy}
              onChange={(event) => setApproved(event.target.checked)}
            />{' '}
            {tr('bots_upgrade_agree')}
          </span>
        </label>
      ) : null}
      <p className="bots-hint">
        {tr('bots_upgrade_retained')}
      </p>
      <div className="bots-detail-actions">
        <button
          type="button"
          disabled={busy || !upgradeReady(plan, choices, approved)}
          onClick={() => onUpgrade(choices, approved)}
        >
          {tr('bots_upgrade_do_update', plan.to.version)}
        </button>
        <button type="button" disabled={busy} onClick={onDecline}>
          {tr('bots_upgrade_stay', plan.from.version)}
        </button>
      </div>
    </section>
  );
}
