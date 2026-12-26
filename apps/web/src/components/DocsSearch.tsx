import { KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from 'react';
import { docGroups } from '../data/docs/navigation';
import { getDocSummary, loadDocSearch } from '../data/docs/browser';
import type { DocSearchResult } from '../data/docs/search';
import { Locale } from '../utils/locale';
import { IconArrowRight, IconClose, IconDocs, IconSearch } from './Icons';
import { RouteLink } from './RouteLink';

interface DocsSearchProps {
  locale: Locale;
  open: boolean;
  onClose: () => void;
  focus?: 'product' | 'sdk';
}

const productSuggestions = ['install', 'first-session', 'sessions', 'skills', 'settings', 'help'];
const sdkSuggestions = ['harness', 'llm-client', 'mobile-linux', 'bridge-client', 'api-reference', 'overview'];

export function DocsSearch({ locale, open, onClose, focus = 'product' }: DocsSearchProps) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const instructionsId = useId();
  const countId = useId();
  const suggestedPages = focus === 'sdk' ? sdkSuggestions : productSuggestions;
  const [index, setIndex] = useState<{ locale: Locale; search?: (query: string) => DocSearchResult[] }>();
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (!open) return;
    let current = true;
    void loadDocSearch(locale).then(
      search => { if (current) setIndex({ locale, search }); },
      () => { if (current) setIndex({ locale }); },
    );
    return () => { current = false; };
  }, [open, locale, attempt]);
  const search = index?.locale === locale ? index.search : undefined;
  const results = useMemo<DocSearchResult[]>(() => query.trim() ? search?.(query) ?? [] : suggestedPages.flatMap((id) => {
    const page = getDocSummary(id);
    return page ? [{ page, excerpt: page.description[locale] }] : [];
  }), [query, locale, suggestedPages, search]);
  const t = (en: string, zh: string) => locale === 'zh' ? zh : en;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !open) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!dialog.open) dialog.showModal();
    inputRef.current?.focus();
    return () => {
      if (dialog.open) dialog.close();
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [open]);

  const resultLinks = () => Array.from(resultsRef.current?.querySelectorAll<HTMLAnchorElement>('[data-doc-result]') ?? []);
  const handleKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (event.nativeEvent.isComposing) return;
    const links = resultLinks();
    const target = event.target;
    const focusedIndex = links.findIndex((link) => link === target);
    const fromInput = target === inputRef.current;
    if (!fromInput && focusedIndex < 0) return;
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && links.length) {
      event.preventDefault();
      const next = fromInput
        ? event.key === 'ArrowDown' ? 0 : links.length - 1
        : (focusedIndex + (event.key === 'ArrowDown' ? 1 : -1) + links.length) % links.length;
      setActiveIndex(next);
      links[next]?.focus();
      links[next]?.scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'Enter' && fromInput && links.length) {
      event.preventDefault();
      links[Math.min(activeIndex, links.length - 1)]?.click();
    }
  };

  return <dialog
    ref={dialogRef}
    className="developer-search-modal"
    aria-label={t('Search documentation', '搜索文档')}
    onKeyDown={handleKeyDown}
    onCancel={(event) => { event.preventDefault(); onClose(); }}
    onClick={(event) => {
      const bounds = event.currentTarget.getBoundingClientRect();
      if (event.target === event.currentTarget && (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom)) onClose();
    }}
  >
    <div className="developer-search-input">
      <IconSearch width={21} height={21} />
      <input
        ref={inputRef}
        type="search"
        value={query}
        onChange={(event) => { setQuery(event.target.value); setActiveIndex(0); }}
        placeholder={focus === 'sdk' ? t('Search SDKs, APIs, and guides…', '搜索 SDK、API 和集成指南…') : t('Search install, sessions, and models…', '搜索安装、会话和模型…')}
        aria-label={t('Search documentation', '搜索文档')}
        aria-describedby={`${countId} ${instructionsId}`}
        autoComplete="off"
      />
      <button type="button" onClick={onClose} aria-label={t('Close search', '关闭搜索')}><IconClose width={18} height={18} /></button>
    </div>
    <div ref={resultsRef} className="developer-search-results">
      <p id={countId} className="developer-search-caption" role="status" aria-live="polite">{query.trim() ? t(`${results.length} results`, `${results.length} 条结果`) : (focus === 'sdk' ? t('Explore the SDKs', '探索开发者文档') : t('Suggested guides', '推荐阅读'))}</p>
      {query.trim() && !search ? index?.locale === locale
        ? <button type="button" onClick={() => { setIndex(undefined); retry(value => value + 1); }}>{t('Could not load search. Retry', '搜索加载失败，重试')}</button>
        : <p role="status">{t('Loading search…', '正在加载搜索…')}</p>
      : results.length ? results.map(({ page, excerpt, sectionId }, index) => <RouteLink
        key={page.id}
        href={page.id === 'overview' ? '/docs' : `/docs/${page.id}${sectionId ? '#' + sectionId : ''}`}
        className={`developer-search-result${index === activeIndex ? ' is-selected' : ''}`}
        data-doc-result=""
        onFocus={() => setActiveIndex(index)}
        onMouseEnter={() => setActiveIndex(index)}
        onClick={onClose}
      >
        <IconDocs width={19} height={19} />
        <div><span className="developer-search-result-group">{docGroups.find((group) => group.id === page.group)?.title[locale]}</span><strong>{page.title[locale]}</strong><p>{excerpt}</p></div>
        <IconArrowRight width={16} height={16} />
      </RouteLink>) : <div className="developer-empty-results"><IconSearch width={24} height={24} /><strong>{t('No matching pages', '没有找到相关页面')}</strong><p>{focus === 'sdk' ? t('Try a symbol like ChatRequest, HarnessBuilder, or boot.', '试试搜索 ChatRequest、HarnessBuilder 或 boot。') : t('Try install, permissions, or remote control.', '试试搜索安装、权限或远控。')}</p></div>}
    </div>
    {query.trim() ? <a className="developer-api-search-link" href={`/docs/api-reference?q=${encodeURIComponent(query.trim())}`} onClick={onClose}>{t('Search all API declarations for', '在全部 API 声明中搜索')} “{query.trim()}” <IconArrowRight width={15} height={15} /></a> : null}
    <div className="developer-search-footer" id={instructionsId}><span>{focus === 'sdk' ? t('Search SDK guides & examples', '搜索 SDK 指南与示例') : t('Search product guides', '搜索使用指南')}</span><span><kbd>↑</kbd><kbd>↓</kbd> {t('navigate', '选择')} <kbd>Enter</kbd> {t('open', '打开')} <kbd>Esc</kbd> {t('close', '关闭')}</span></div>
  </dialog>;
}
