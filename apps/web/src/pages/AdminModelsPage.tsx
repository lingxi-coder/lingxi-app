import googleIcon from '../assets/google-g.png';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { GoogleAuthProvider, onAuthStateChanged, signInWithEmailAndPassword, signInWithPopup, signOut, type User } from 'firebase/auth';
import { auth } from '../admin/firebase';
import { catalogRequest, type Catalog, type Draft, type Model, type Platform, type Release } from '../admin/catalog';
import type { Locale } from '../utils/locale';
import '../admin/admin.css';

type Tab = 'models' | 'providers' | 'releases' | 'preview' | 'json';
const defaultCapabilities = ["catalog.execution_definition.v1", "protocol.open_ai_responses", "protocol.open_ai_chat", "protocol.anthropic_messages", "protocol.gemini_generate_content"];
const allPlatforms: Platform[] = ['desktop', 'android', 'ios', 'cli'];
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const blankModel = (providerId: string): Model => ({ providerId, id: 'new-model', name: 'New model', description: '', status: 'disabled', requiredCapabilities: [], order: 0, platforms: [...allPlatforms], minAppVersion: '0.0.0', maxAppVersion: null, contextWindow: 128000, maxOutputTokens: 8192, capabilities: { tools: true, vision: false, reasoning: false, audio: false }, inputModalities: ['text'], outputModalities: ['text'], pricing: null });

type AdminSession = { user: User | null; generation: number; signal: AbortSignal };

export default function AdminModelsPage({ locale }: { locale: Locale }) {
  const [session, setSession] = useState<AdminSession>();
  useEffect(() => {
    let controller: AbortController | undefined;
    const stop = onAuthStateChanged(auth, user => {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      // UID alone cannot distinguish signing out and back in within a single React batch.
      setSession(previous => ({ user, signal, generation: (previous?.generation ?? 0) + 1 }));
    });
    return () => { stop(); controller?.abort(); };
  }, []);
  return <AdminEditor key={session?.generation} session={session} locale={locale} />;
}

function AdminEditor({ locale, session }: { locale: Locale; session?: AdminSession }) {
  const user = session?.user;
  const signal = session?.signal;
  const zh = locale === 'zh', t = (cn: string, en: string) => zh ? cn : en;
  const [runtimeCapabilitiesText, setRuntimeCapabilitiesText] = useState(defaultCapabilities.join('\n'));
  const runtimeCapabilities = runtimeCapabilitiesText.split(/[\s,]+/).filter(Boolean);
  const [draft, setDraft] = useState<Draft | null>(null), [releases, setReleases] = useState<Release[]>([]);
  const [tab, setTab] = useState<Tab>('models'), [query, setQuery] = useState(''), [providerId, setProviderId] = useState('');
  const [selected, setSelected] = useState<number | null>(null), [page, setPage] = useState(0);
  const [dirty, setDirty] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [email, setEmail] = useState(''), [password, setPassword] = useState(''), [label, setLabel] = useState('');
  const [raw, setRaw] = useState<{ base: Draft; text: string } | null>(null), [platform, setPlatform] = useState<Platform>('desktop'), [appVersion, setAppVersion] = useState('0.1.0');
  const [preview, setPreview] = useState<Catalog | null>(null);
  const serialized = useMemo(() => draft && tab === 'json' ? JSON.stringify(draft.catalog, null, 2) : '', [draft, tab]);
  const jsonText = raw && raw.base === draft ? raw.text : serialized;
  const unapplied = tab === 'json' && jsonText !== serialized;
  const replaceDraft = (next: Draft) => {
    setDraft(next); setRaw(null); setPreview(null); setSelected(null); setDirty(next.revision === 0);
  };
  useEffect(() => {
    if (!user || !signal || signal.aborted) return;
    const load = new AbortController();
    const cancel = () => load.abort();
    signal.addEventListener('abort', cancel, { once: true });
    void Promise.all([
      catalogRequest<Draft>(user, '/v1/admin/models', undefined, 'GET', load.signal),
      catalogRequest<{ releases: Release[] }>(user, '/v1/admin/releases', undefined, 'GET', load.signal),
    ]).then(([next, history]) => { if (!load.signal.aborted) { replaceDraft(next); setReleases(history.releases); } })
      .catch((e) => { if (!load.signal.aborted) setError(message(e)); });
    return () => { signal.removeEventListener('abort', cancel); cancel(); };
  }, [user, signal]);
  useEffect(() => { setPage(0); }, [query, providerId]);
  useEffect(() => {
    if (!dirty && !unapplied) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn); return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, unapplied]);
  const rows = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return draft?.catalog.models.map((model, index) => ({ model, index })).filter(({ model }) =>
      (!providerId || model.providerId === providerId) && (!needle || `${model.id} ${model.name} ${model.providerId}`.toLocaleLowerCase().includes(needle))) || [];
  }, [draft, query, providerId]);
  const edit = (fn: (catalog: Catalog) => Catalog) => { setDraft((old) => old ? { ...old, catalog: fn(old.catalog) } : old); setDirty(true); setNotice(''); setPreview(null); };
  const editModel = (patch: Partial<Model>) => { if (selected !== null) edit((c) => ({ ...c, models: c.models.map((m, i) => i === selected ? { ...m, ...patch } : m) })); };
  const current = selected === null ? null : draft?.catalog.models[selected];
  const action = async (fn: () => Promise<void>) => {
    if (busy || signal?.aborted) return;
    setBusy(true); setError(''); setNotice('');
    try { await fn(); } catch (e) { setError(message(e)); } finally { setBusy(false); }
  };
  const save = () => action(async () => {
    if (!draft || !user || unapplied) return;
    const next = await catalogRequest<Draft>(user, '/v1/admin/models', { expectedRevision: draft.revision, catalog: draft.catalog }, 'PUT', signal);
    setDraft(next); setRaw(null); setPreview(null); setDirty(false); setNotice(t('草稿已保存。', 'Draft saved.'));
  });
  const publish = (event: FormEvent) => { event.preventDefault(); void action(async () => {
    if (!draft || !user || dirty) return;
    await catalogRequest<Release>(user, '/v1/admin/releases', { expectedRevision: draft.revision, label }, 'POST', signal);
    setLabel('');
    setNotice(t('已发布。目录 API 现在使用这个版本。', 'Published. The catalog API now serves this release.'));
    try {
      const result = await catalogRequest<{ releases: Release[] }>(user, '/v1/admin/releases', undefined, 'GET', signal);
      setReleases(result.releases);
    } catch {
      setError(t('发布已成功，历史记录暂时无法刷新。请稍后刷新页面。', 'Published. Could not reload the history. Refresh the page later.'));
    }
  }); };

  const header = <header className="catalog-top"><a href="/" className="catalog-brand">灵犀 <span>LINGXI</span></a><span className="catalog-kicker">{t('模型管理', 'MODEL OPERATIONS')}</span><a href="https://console.firebase.google.com/project/lingxi-5e4b2/overview" target="_blank" rel="noreferrer">Firebase ↗</a></header>;
  if (user === undefined) return <main className="catalog-shell">{header}<p role="status">{t('正在恢复登录…', 'Restoring session…')}</p></main>;
  if (!user) return <main className="catalog-shell">{header}<section className="catalog-login"><span className="catalog-kicker">{t('管理员入口', 'ADMINISTRATOR ACCESS')}</span><h1>{t('让每一个模型，\n找到它的位置。', 'A considered home\nfor every model.')}</h1><p>{t('管理官方模型目录、平台适配与版本发布。使用已授予管理员权限的灵犀账户登录。', 'Manage official models, platform availability, and versioned releases. Sign in with a LingXi administrator account.')}</p><button className="button catalog-google" disabled={busy} onClick={() => void action(async () => { await signInWithPopup(auth, new GoogleAuthProvider()); })}><img src={googleIcon} alt="" width={20} height={20} />{t('使用 Google 登录', 'Continue with Google')}</button><span className="catalog-divider">{t('或使用邮箱', 'OR EMAIL')}</span><form onSubmit={(e) => { e.preventDefault(); void action(async () => { await signInWithEmailAndPassword(auth, email, password); }); }}><label>{t('邮箱', 'Email')}<input type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required /></label><label>{t('密码', 'Password')}<input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></label><button className="button" disabled={busy}>{t('登录', 'Sign in')}</button></form>{error ? <p role="alert" className="catalog-error">{error}</p> : null}</section></main>;

  const tabs: [Tab, string][] = [['models', t('模型目录', 'Models')], ['providers', t('提供商', 'Providers')], ['releases', t('发布历史', 'Releases')], ['preview', t('版本预览', 'Preview')], ['json', t('导入与导出', 'Import / export')]];
  return <main className="catalog-shell">{header}<div className="catalog-workspace"><aside className="catalog-sidebar"><span className="catalog-kicker">CATALOG / 01</span><h2>{t('模型目录', 'Model catalog')}</h2><nav aria-label={t('管理导航', 'Administration')}>{tabs.map(([id, title]) => <button key={id} aria-current={tab === id ? 'page' : undefined} onClick={() => { if (id === tab) return;
      if (unapplied && !window.confirm(t('放弃尚未应用的 JSON 修改？', 'Discard unapplied JSON changes?'))) return;
      setTab(id); setRaw(null); }}>{title}<span>{id === 'models' ? draft?.catalog.models.length : id === 'providers' ? draft?.catalog.providers.length : ''}</span></button>)}</nav><div className="catalog-account"><b>{user.displayName || t('管理员', 'Administrator')}</b><span>{user.email}</span><button disabled={busy} onClick={() => { if ((!dirty && !unapplied) || window.confirm(t('放弃未保存的修改并退出？', 'Discard unsaved edits and sign out?'))) void action(async () => { await signOut(auth); }); }}>{t('退出登录', 'Sign out')}</button></div></aside>
    <section className="catalog-main"><div className="catalog-heading"><div><span className="catalog-kicker">{t('官方目录 · 版本控制', 'OFFICIAL CATALOG · VERSIONED')}</span><h1>{tabs.find(([id]) => id === tab)?.[1]}</h1></div><div className="catalog-actions"><span className={dirty ? 'catalog-status dirty' : 'catalog-status'}>{dirty ? t('有未保存修改', 'Unsaved edits') : `${t('草稿', 'Draft')} #${draft?.revision ?? '—'}`}</span><button className="button primary" disabled={busy || !draft || !dirty || unapplied} onClick={() => void save()}>{busy ? t('处理中…', 'Working…') : t('保存草稿', 'Save draft')}</button></div></div>
    {error ? <p role="alert" className="catalog-error">{error}</p> : null}{notice ? <p role="status" className="catalog-notice">{notice}</p> : null}
    {!draft ? <div className="catalog-empty"><h2>{t('正在连接管理服务', 'Connecting to administration')}</h2><p>{t('登录账户必须拥有 model_catalog_admin 权限。连接错误会显示在上方。', 'Your account needs model_catalog_admin permission. Connection errors appear above.')}</p><button className="button" onClick={() => void action(async () => { await user.getIdToken(true); if (!signal?.aborted) window.location.reload(); })}>{t('重新连接', 'Reconnect')}</button></div> : <>
    {tab === 'models' ? <><div className="catalog-toolbar"><input aria-label={t('搜索模型', 'Search models')} placeholder={t('搜索模型名称、ID、提供商…', 'Search models, IDs, providers…')} value={query} onChange={(e) => setQuery(e.target.value)} /><select aria-label={t('提供商筛选', 'Filter by provider')} value={providerId} onChange={(e) => setProviderId(e.target.value)}><option value="">{t('全部提供商', 'All providers')}</option>{draft.catalog.providers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select><button className="button" disabled={!draft.catalog.providers.length || busy} onClick={() => { const next = draft.catalog.models.length; edit((c) => ({ ...c, models: [...c.models, blankModel(providerId || c.providers[0].id)] })); setSelected(next); }}>{t('＋ 新建模型', '＋ Add model')}</button></div>
      <div className="catalog-model-layout"><div><div className="catalog-table-scroll"><table className="catalog-table"><thead><tr><th>{t('模型', 'Model')}</th><th>{t('上下文', 'Context')}</th><th>{t('平台', 'Platforms')}</th><th>{t('状态', 'Status')}</th></tr></thead><tbody>{rows.slice(page * 40, (page + 1) * 40).map(({ model: m, index }) => <tr key={index} className={selected === index ? 'selected' : ''}><td><button className="catalog-model-link" onClick={() => setSelected(index)}><strong>{m.name}</strong><code>{m.providerId} / {m.id}</code></button></td><td className="catalog-number">{m.contextWindow.toLocaleString()}</td><td><span className="catalog-platforms">{m.platforms.join(' · ')}</span></td><td><span className={m.status === 'active' ? 'catalog-tag' : 'catalog-tag muted'}>{m.status}</span></td></tr>)}</tbody></table></div>{!rows.length ? <p className="catalog-empty">{t('没有匹配的模型。', 'No matching models.')}</p> : null}<div className="catalog-pagination"><span>{rows.length} {t('个模型', 'models')} · {page + 1} / {Math.max(1, Math.ceil(rows.length / 40))}</span><div><button disabled={page === 0} onClick={() => setPage((p) => p - 1)}>{t('上一页', 'Previous')}</button><button disabled={(page + 1) * 40 >= rows.length} onClick={() => setPage((p) => p + 1)}>{t('下一页', 'Next')}</button></div></div></div>
      <aside className="catalog-editor">{current ? <fieldset disabled={busy}><legend>{t('模型详情', 'Model details')}</legend><label>{t('提供商', 'Provider')}<select value={current.providerId} onChange={(e) => editModel({ providerId: e.target.value })}>{draft.catalog.providers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>{(['id', 'name', 'description'] as const).map((key) => <label key={key}>{key === 'id' ? 'Model ID' : key === 'name' ? t('显示名称', 'Display name') : t('描述', 'Description')}{key === 'description' ? <textarea rows={3} value={current[key]} onChange={(e) => editModel({ [key]: e.target.value })} /> : <input value={current[key]} onChange={(e) => editModel({ [key]: e.target.value })} />}</label>)}
      <div className="catalog-two">{(['contextWindow', 'maxOutputTokens', 'order'] as const).map((key) => <label key={key}>{key === 'contextWindow' ? t('上下文长度', 'Context tokens') : key === 'maxOutputTokens' ? t('最大输出', 'Max output') : t('排序', 'Order')}<input type="number" min={key === 'order' ? 0 : 1} value={current[key]} onChange={(e) => editModel({ [key]: Number(e.target.value) })} /></label>)}</div><div className="catalog-two"><label>{t('最低版本（含）', 'Minimum version (inclusive)')}<input value={current.minAppVersion} onChange={(e) => editModel({ minAppVersion: e.target.value })} /></label><label>{t('最高版本（含）', 'Maximum version (inclusive)')}<input placeholder={t('不限', 'No maximum')} value={current.maxAppVersion || ''} onChange={(e) => editModel({ maxAppVersion: e.target.value || null })} /></label></div>
      <label>{t('模型状态', 'Model status')}<select value={current.status} onChange={(e) => editModel({ status: e.target.value as Model['status'] })}><option value="active">{t('正常展示', 'Active')}</option><option value="deprecated">{t('不推荐新选，保留已有使用', 'Deprecated')}</option><option value="disabled">{t('停止调用', 'Disabled')}</option></select></label><label>{t('所需运行能力（每行一个）', 'Required runtime capabilities (one per line)')}<textarea value={current.requiredCapabilities.join('\n')} onChange={(e) => editModel({ requiredCapabilities: e.target.value.split(/[\s,]+/).filter(Boolean) })} /></label><span className="catalog-field-title">{t('适用平台', 'Availability')}</span><div className="catalog-checks">{allPlatforms.map((p) => <label className="catalog-check" key={p}><input type="checkbox" checked={current.platforms.includes(p)} onChange={(e) => editModel({ platforms: e.target.checked ? [...current.platforms, p] : current.platforms.filter((x) => x !== p) })} />{p}</label>)}</div><span className="catalog-field-title">{t('能力', 'Capabilities')}</span><div className="catalog-checks">{(Object.keys(current.capabilities) as (keyof Model['capabilities'])[]).map((cap) => <label key={cap} className="catalog-check"><input type="checkbox" checked={current.capabilities[cap]} onChange={(e) => editModel({ capabilities: { ...current.capabilities, [cap]: e.target.checked } })} />{cap}</label>)}</div>
      <span className="catalog-field-title">{t('每百万 token 定价', 'Price per million tokens')}</span><label className="catalog-check"><input type="checkbox" checked={current.pricing !== null} onChange={(e) => editModel({ pricing: e.target.checked ? { currency: 'USD', inputPerMillion: 0, outputPerMillion: 0 } : null })} />{t('提供定价信息', 'Include pricing')}</label>{current.pricing ? <><label>{t('币种', 'Currency')}<select value={current.pricing.currency} onChange={(e) => editModel({ pricing: { ...current.pricing!, currency: e.target.value as 'USD' | 'CNY' } })}><option>USD</option><option>CNY</option></select></label><div className="catalog-two">{(['inputPerMillion', 'outputPerMillion', 'cacheReadPerMillion', 'cacheWritePerMillion'] as const).map((key) => <label key={key}>{key}<input type="number" min="0" step="any" value={current.pricing?.[key] ?? ''} onChange={(e) => { const pricing = { ...current.pricing! }; if (e.target.value === '' && (key === 'cacheReadPerMillion' || key === 'cacheWritePerMillion')) delete pricing[key]; else pricing[key] = Number(e.target.value); editModel({ pricing }); }} /></label>)}</div></> : null}<button className="catalog-delete" onClick={() => { if (window.confirm(t('从草稿删除这个模型？已发布版本不受影响。', 'Delete this model from the draft? Published releases remain unchanged.'))) { edit((c) => ({ ...c, models: c.models.filter((_, i) => i !== selected) })); setSelected(null); } }}>{t('删除草稿中的模型', 'Delete model from draft')}</button></fieldset> : <div className="catalog-empty"><span>↖</span><p>{t('选择一个模型\n编辑它的能力与发布范围。', 'Select a model to edit its capabilities and availability.')}</p></div>}</aside></div></> : null}
    {tab === 'providers' ? <div className="catalog-provider-grid">{draft.catalog.providers.map((p, index) => <fieldset key={index} disabled={busy}><legend>{p.name}</legend><code>{p.id}</code>{(['id', 'name', 'baseUrl', 'protocol', 'description', 'defaultModelId'] as const).map((key) => <label key={key}>{key}<input value={p[key]} onChange={(e) => edit((c) => ({ ...c, providers: c.providers.map((v, i) => i === index ? { ...v, [key]: e.target.value } : v) }))} /></label>)}<label className="catalog-check"><input type="checkbox" checked={p.enabled} onChange={(e) => edit((c) => ({ ...c, providers: c.providers.map((v, i) => i === index ? { ...v, enabled: e.target.checked } : v) }))} />{t('启用提供商', 'Provider enabled')}</label></fieldset>)}<button className="button" disabled={busy} onClick={() => edit((c) => ({ ...c, providers: [...c.providers, { id: `provider-${c.providers.length + 1}`, name: 'New provider', description: '', baseUrl: 'https://api.example.com/v1', protocol: 'open_ai_chat', enabled: false, order: c.providers.length, regions: [], defaultModelId: 'new-model', requiredCapabilities: ['catalog.execution_definition.v1', 'protocol.open_ai_chat'], executionDefinition: { format: 'llm-client-preset-toml', source: '', sha256: '' } }] }))}>{t('＋ 新建提供商', '＋ Add provider')}</button></div> : null}
    {tab === 'releases' ? <><form className="catalog-publish" onSubmit={publish}><h2>{t('发布当前草稿', 'Publish this draft')}</h2><p>{t('保存并预览后，为这次发布写一个简短说明。发布会生成不可变快照。', 'Save and preview your changes, then describe this release. Publishing creates an immutable snapshot.')}</p><label>{t('发布说明', 'Release note')}<input required maxLength={160} value={label} onChange={(e) => setLabel(e.target.value)} placeholder={t('例如：更新 Claude 模型与 Android 版本范围', 'Example: update Claude models and Android availability')} /></label><button className="button primary" disabled={busy || dirty || draft.revision === 0}>{t('发布目录', 'Publish catalog')}</button>{dirty ? <p>{t('请先保存草稿。', 'Save the draft first.')}</p> : null}</form><div className="catalog-release-list">{releases.map((r, i) => <article key={r.id}><div><span className="catalog-kicker">{i === 0 ? t('当前发布', 'CURRENT RELEASE') : t('历史发布', 'PREVIOUS RELEASE')}</span><h3>{r.label}</h3><time>{new Date(r.createdAt).toLocaleString(zh ? 'zh-CN' : 'en-US')}</time><code>{r.id}</code></div><button className="button" disabled={busy || dirty} onClick={() => void action(async () => { const next = await catalogRequest<Draft>(user, `/v1/admin/releases/${r.id}/restore`, { expectedRevision: draft.revision }, 'POST', signal); replaceDraft(next); setNotice(t('已恢复到草稿，请预览并重新发布。', 'Restored to draft. Preview before publishing again.')); })}>{t('恢复到草稿', 'Restore to draft')}</button></article>)}{!releases.length ? <p>{t('还没有发布记录。保存草稿后即可首次发布。', 'No releases yet. Save the draft to publish the first version.')}</p> : null}</div></> : null}
    {tab === 'preview' ? <><form className="catalog-preview-controls" onSubmit={(e) => { e.preventDefault(); void action(async () => { setPreview(await catalogRequest<Catalog>(user, '/v1/admin/preview', { expectedRevision: draft.revision, catalog: draft.catalog, platform, appVersion, runtimeCapabilities }, 'POST', signal)); }); }}><label>{t('平台', 'Platform')}<select aria-label={t('平台', 'Platform')} value={platform} onChange={(e) => setPlatform(e.target.value as Platform)}>{allPlatforms.map((p) => <option key={p}>{p}</option>)}</select></label><label>{t('应用版本', 'App version')}<input required value={appVersion} onChange={(e) => setAppVersion(e.target.value)} /></label><label>{t('客户端运行能力（每行一个）', 'Client runtime capabilities (one per line)')}<textarea value={runtimeCapabilitiesText} onChange={(e) => setRuntimeCapabilitiesText(e.target.value)} /></label><button className="button primary" disabled={busy}>{t('预览当前草稿', 'Preview current draft')}</button></form>{preview ? <><p className="catalog-preview-summary">{preview.providers.length} {t('个提供商', 'providers')} / <strong>{preview.models.length}</strong> {t('个可用模型', 'available models')}</p><div className="catalog-table-scroll"><table className="catalog-table"><thead><tr><th>{t('模型', 'Model')}</th><th>{t('提供商', 'Provider')}</th><th>{t('版本范围（含边界）', 'Version range (inclusive)')}</th></tr></thead><tbody>{preview.models.map((m) => <tr key={JSON.stringify([m.providerId, m.id])}><td>{m.name}<code>{m.id}</code></td><td>{m.providerId}</td><td>{m.minAppVersion} — {m.maxAppVersion || '∞'}</td></tr>)}</tbody></table></div></> : <div className="catalog-empty">{t('选择平台与版本，查看草稿中的可用模型。', 'Choose a platform and version to inspect draft availability.')}</div>}</> : null}
    {tab === 'json' ? <section className="catalog-import"><h2>{t('完整目录', 'Complete catalog')}</h2><p>{t('用于批量编辑提供商、模型、模态、定价与版本范围。应用到草稿后，保存时会进行完整校验。', 'Bulk edit providers, models, modalities, pricing, and version ranges. Saving performs full server-side validation.')}</p><textarea aria-label="Catalog JSON" spellCheck={false} disabled={busy} value={jsonText} onChange={(e) => setRaw({ base: draft, text: e.target.value })} /><div className="catalog-actions"><button className="button" disabled={busy} onClick={() => void action(async () => { const data = JSON.parse(jsonText) as Catalog; await catalogRequest<Catalog>(user, '/v1/admin/preview', { expectedRevision: draft.revision, catalog: data, platform, appVersion, runtimeCapabilities }, 'POST', signal); setRaw(null); edit(() => data); setSelected(null); setNotice(t('JSON 已校验并应用到草稿，请保存。', 'JSON validated and applied. Save the draft to persist it.')); })}>{t('应用 JSON 到草稿', 'Apply JSON to draft')}</button><button className="button" onClick={() => { const blob = new Blob([JSON.stringify(draft.catalog, null, 2)], { type: 'application/json' }); const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = `lingxi-models-draft-${draft.revision}.json`; a.click(); URL.revokeObjectURL(url); }}>{t('导出草稿', 'Export draft')}</button></div></section> : null}
    </>}
    </section></div></main>;
}
