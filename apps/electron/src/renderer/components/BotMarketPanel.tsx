import { ReportButton } from './SafetyReport';
import { tr } from '../i18n/locale';
import { useEffect, useId, useRef, useState } from 'react';
import type { BotsApi, BotUi, BotSkillUi } from '../../shared/bots';
import type {
  BotPackagePreview,
  BotUpgradePlan,
} from '../../shared/botMarket';
import { BotUpgradeReview } from './BotUpgradeReview';

/** Publication is an explicit snapshot review, independent of the Bot's private configuration. */
export function BotMarketPanel({
  api,
  bot,
  titleId,
  onInstalled,
  upgradeBlocked,
}: {
  api: BotsApi;
  bot: BotUi;
  titleId: string;
  onInstalled(bot: BotUi): void;
  upgradeBlocked?: boolean;
}) {
  const [copyIntent, setCopyIntent] = useState(() => crypto.randomUUID());
  const [skills, setSkills] = useState<BotSkillUi[]>(),
    [selected, setSelected] = useState<string[]>([]);
  const [publicName, setPublicName] = useState(bot.name);
  const [version, setVersion] = useState('1.0.0'),
    [license, setLicense] = useState(''),
    [licenseText, setLicenseText] = useState('');
  const [resources, setResources] = useState(''),
    [examples, setExamples] = useState('');
  const [preview, setPreview] = useState<BotPackagePreview>(),
    [confirmed, setConfirmed] = useState(false);
  const [upgrade, setUpgrade] = useState<BotUpgradePlan>();
  const [summary, setSummary] = useState(bot.description.slice(0, 160)),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [status, setStatus] = useState('');
  const id = useId();
  const stepHeading = useRef<HTMLHeadingElement>(null);
  const reviewing = preview !== undefined;
  const wasReviewing = useRef(reviewing);
  useEffect(() => {
    if (wasReviewing.current !== reviewing) stepHeading.current?.focus();
    wasReviewing.current = reviewing;
  }, [reviewing]);
  useEffect(() => {
    let live = true;
    setPublicName(bot.name);
    setPreview(undefined);
    setConfirmed(false);
    setUpgrade(undefined);
    setSelected([]);
    setSkills(undefined);
    void api.skills.list(bot.botId).then(
      (value) => {
        if (live) setSkills(value);
      },
      (cause) => {
        if (live) {
          setSkills([]);
          setError(String(cause));
        }
      },
    );
    return () => {
      live = false;
    };
  }, [api, bot.botId, bot.revision]);
  const perform = async (operation: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      await operation();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  const prepare = () =>
    perform(async () => {
      const result = await api.market({
        action: 'prepare',
        selection: {
          botId: bot.botId,
          expectedRevision: bot.revision,
          ...(publicName !== bot.name ? { publicName } : {}),
          version,
          license,
          licenseText,
          skills: selected,
          resources: resources
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean)
            .map((id) => ({ id, required: true })),
          examples: examples
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean),
        },
      });
      if (!result || !('manifest' in result))
        throw new Error(tr('bots_market_no_preview'));
      setPreview(result);
      setConfirmed(false);
    });
  const complete = (action: 'publish' | 'export') =>
    perform(async () => {
      if (!preview || !confirmed) return;
      const result = await api.market(
        action === 'export'
          ? {
              action,
              previewId: preview.id,
              digest: preview.digest,
              confirmed: true,
            }
          : {
              action,
              previewId: preview.id,
              digest: preview.digest,
              confirmed: true,
              metadata: {
                name: preview.manifest.name,
                summary,
                description: summary,
                category: 'tools',
                notes: `Bot ${preview.manifest.version}`,
              },
            },
      );
      if (action === 'export' && result && 'exported' in result && result.exported)
        setStatus(tr('bots_market_exported'));
      if (action === 'publish' && result && 'status' in result)
        setStatus(tr('bots_market_submitted', result.status));
    });
  return (
    <section className="bots-market" aria-labelledby={titleId}>
      <header className="bots-market-header">
        <div className="bots-market-actions">
          <ReportButton kind="bot" excerpt={bot.marketOrigin ? bot.marketOrigin.listingId + ' · ' + bot.marketOrigin.releaseId : undefined} />
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void perform(async () => {
                await api.market({ action: 'browse' });
              })
            }
          >
            {tr('bots_market_browse')}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void perform(async () => {
                await api.market({ action: 'manage' });
              })
            }
          >
            {tr('bots_market_published')}
          </button>
        </div>
        <p className="bots-hint">
          {tr('bots_market_intro')}
        </p>
      </header>
      {bot.marketOrigin ? <section className="bots-market-section" aria-labelledby={`${id}-installed`}>
        <h3 id={`${id}-installed`}>{tr('bots_market_installed')}</h3>
        <p className="bots-hint">
          {bot.marketOrigin.releaseId}. {tr('bots_market_install_hint')}
        </p>
        <div className="bots-market-actions">
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void perform(async () => {
                const origin = bot.marketOrigin!;
                const result = await api.market({
                  action: 'install',
                  listingId: origin.listingId,
                  versionId: origin.releaseId,
                  copyIntent,
                });
                if (result && 'revision' in result) {
                  onInstalled(result);
                  setCopyIntent(crypto.randomUUID());
                  setStatus(
                    tr('bots_market_copied', result.name),
                  );
                }
              })
            }
          >
            {tr('bots_market_copy')}
          </button>
          {!upgrade ? (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void perform(async () => {
                  const plan = await api.market({
                    action: 'checkUpgrade',
                    botId: bot.botId,
                  });
                  if (plan && 'kind' in plan && plan.kind === 'upgrade')
                    setUpgrade(plan);
                  else setStatus(tr('bots_market_latest'));
                })
              }
            >
              {tr('bots_market_check')}
            </button>
          ) : null}
        </div>
        {upgrade ? (
          <BotUpgradeReview
            plan={upgrade}
            busy={busy || !!upgradeBlocked}
            onDecline={() => {
              setUpgrade(undefined);
              setStatus(
                tr('bots_market_keep', upgrade.from.version),
              );
            }}
            onUpgrade={(choices, approveAccess) =>
              void perform(async () => {
                try {
                  const result = await api.market({
                    action: 'upgrade',
                    botId: upgrade.botId,
                    expectedRevision: upgrade.expectedRevision,
                    releaseId: upgrade.to.releaseId,
                    plan: upgrade.digest,
                    choices,
                    approveAccess,
                  });
                  if (result && 'revision' in result) onInstalled(result);
                  setUpgrade(undefined);
                  setStatus(tr('bots_market_updated', upgrade.to.version));
                } catch (cause) {
                  // The Bot or the release changed since the review: it is shown again, and nothing was written.
                  if (/BOT_UPGRADE_CHANGED/.test(String(cause))) {
                    setUpgrade(undefined);
                    throw new Error(
                      tr('bots_market_changed'),
                    );
                  }
                  throw cause;
                }
              })
            }
          />
        ) : null}
      </section> : null}
      {!preview ? (
        <form
          className="bots-market-form"
          onSubmit={(event) => {
            event.preventDefault();
            void prepare();
          }}
        >
          <div className="bots-market-grid">
            <section className="bots-market-section" aria-labelledby={`${id}-details`}>
              <h3 ref={stepHeading} tabIndex={-1} id={`${id}-details`}>{tr('bots_market_license')}</h3>
              <label className="bots-field">
                <span className="bots-label">{tr('bots_field_name')} · {publicName.length}/60</span>
                <input name="publicName" required maxLength={60} value={publicName}
                  onChange={event => setPublicName(event.target.value)} disabled={busy} />
              </label>
              <label className="bots-field">
                <span className="bots-label">{tr('bots_market_version')}</span>
                <input name="version" required spellCheck={false} value={version} onChange={(event) => setVersion(event.target.value)} disabled={busy} />
              </label>
              <label className="bots-field">
                <span className="bots-label">{tr('bots_market_identifier')}</span>
                <input name="license" required spellCheck={false} placeholder="LicenseRef-Author-Defined" value={license} onChange={(event) => setLicense(event.target.value)} disabled={busy} />
              </label>
              <label className="bots-field">
                <span className="bots-label">{tr('bots_market_text')}</span>
                <textarea name="licenseText" rows={4} required value={licenseText} onChange={(event) => setLicenseText(event.target.value)} disabled={busy} />
              </label>
            </section>
            <section className="bots-market-section" aria-labelledby={`${id}-contents`}>
              <h3 id={`${id}-contents`}>{tr('bots_market_contents')}</h3>
              <fieldset className="bots-market-skills" disabled={busy}>
                <legend className="bots-label">{tr('bots_market_skills')}</legend>
                {skills?.length ? (
                  <div className="bots-market-skill-list">
                    {skills.map((skill) => (
                      <label className="bots-market-option" key={skill.name}>
                        <input
                          type="checkbox"
                          name="skills"
                          value={skill.name}
                          checked={selected.includes(skill.name)}
                          onChange={(event) => {
                            const checked = event.target.checked;
                            setSelected((value) => checked ? [...value, skill.name] : value.filter((name) => name !== skill.name));
                          }}
                        />
                        <span>{skill.name}</span>
                      </label>
                    ))}
                  </div>
                ) : (
                  <p className="bots-muted">{skills ? tr('bots_market_empty') : tr('bots_market_loading')}</p>
                )}
              </fieldset>
              <div className="bots-field">
                <label className="bots-label" htmlFor={`${id}-resources`}>{tr('bots_market_required')}</label>
                <textarea id={`${id}-resources`} name="resources" aria-describedby={`${id}-resources-hint`} rows={2} spellCheck={false} placeholder="travel-notes" value={resources} onChange={(event) => setResources(event.target.value)} disabled={busy} />
                <p className="bots-hint" id={`${id}-resources-hint`}>{tr('bots_market_aliases')}</p>
              </div>
              <div className="bots-field">
                <label className="bots-label" htmlFor={`${id}-examples`}>{tr('bots_market_examples')}</label>
                <textarea id={`${id}-examples`} name="examples" aria-describedby={`${id}-examples-hint`} rows={2} value={examples} onChange={(event) => setExamples(event.target.value)} disabled={busy} />
                <p className="bots-hint" id={`${id}-examples-hint`}>{tr('bots_market_examples_hint')}</p>
              </div>
            </section>
          </div>
          <footer className="bots-market-footer">
            <button
              type="button"
              className="bots-market-secondary"
              disabled={busy}
              onClick={() =>
                void perform(async () => {
                  const recovered = await api.market({ action: 'recover', botId: bot.botId });
                  if (recovered && 'manifest' in recovered) {
                    setPreview(recovered);
                    setConfirmed(false);
                  } else setStatus(tr('bots_market_missing'));
                })
              }
            >
              {tr('bots_market_recover')}
            </button>
            <button type="submit" data-variant="primary" disabled={busy}>{tr('bots_market_review')}</button>
          </footer>
        </form>
      ) : (
        <>
          <section className="bots-market-section" aria-labelledby={`${id}-review`}>
            <h3 ref={stepHeading} tabIndex={-1} id={`${id}-review`}>{tr('bots_market_review')}</h3>
            <p className="bots-hint">
              {preview.manifest.name} · {preview.manifest.version} · {preview.manifest.license}
            </p>
            {preview.warnings?.length ? <p className="bots-problem" role="alert">
              {tr('bots_market_skill_resources', preview.warnings.join(', '))}
            </p> : null}
            <div className="bots-market-files">
              {preview.files.map((file) => (
                <details key={file.path}>
                  <summary>{file.path}</summary>
                  <pre className="bots-memory-content">{file.text}</pre>
                </details>
              ))}
            </div>
            <label className="bots-market-option bots-market-confirm">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(event) => setConfirmed(event.target.checked)}
                disabled={busy}
              />
              <span>
                {tr('bots_market_confirm')}
              </span>
            </label>
            <label className="bots-field">
              <span className="bots-label">{tr('bots_market_summary')}</span>
              <input
                required
                value={summary}
                maxLength={160}
                onChange={(event) => setSummary(event.target.value)}
                disabled={busy}
              />
            </label>
          </section>
          <footer className="bots-market-footer">
            <button
              type="button"
              className="bots-market-secondary"
              disabled={busy}
              onClick={() => {
                setPreview(undefined);
                setConfirmed(false);
              }}
            >
              {tr('bots_market_change')}
            </button>
            <div className="bots-market-actions">
              <button
                type="button"
                disabled={busy || !confirmed}
                onClick={() => void complete('export')}
              >
                {tr('bots_market_export')}
              </button>
              <button
                type="button"
                data-variant="primary"
                disabled={busy || !confirmed || !summary.trim()}
                onClick={() => void complete('publish')}
              >
                {tr('bots_market_publish')}
              </button>
            </div>
          </footer>
        </>
      )}
      {busy ? <p role="status" className="bots-muted">{tr('bots_market_working')}</p> : null}
      {status ? <p role="status" className="bots-muted">{status}</p> : null}
      {error ? (
        <p role="alert" className="bots-problem">
          {error}
        </p>
      ) : null}
    </section>
  );
}
