import { useEffect, useState } from 'react';
import { browserDefinition } from '../../shared/browserCatalog';
import type { BrowserFrame } from '../../shared/computerSettings';
import { desktopHost } from '../bridge/bridgeConnection';
import { currentLocale } from '../i18n/locale';
import type { RunItem } from '../model/runItem';
import { useT } from '../theme/ThemeContext';
import { computerApplication } from './computerApplication';
import { toolImages } from './toolImages';
import { ToolActivityIcon } from './ToolActivityIcon';

const labels: Record<string, string[]> = {
  navigate: ['打开网页', '開啟網頁', 'Opening a page', 'ページを開いています', '페이지 여는 중'],
  click: ['点击页面元素', '點擊頁面元素', 'Clicking on the page', 'クリックしています', '클릭 중'],
  type: ['填写内容', '填寫內容', 'Entering text', '入力しています', '입력 중'],
  scroll: ['滚动页面', '捲動頁面', 'Scrolling the page', 'スクロールしています', '스크롤 중'],
  page: ['查看页面', '查看頁面', 'Checking the page', 'ページを確認中', '페이지 확인 중'],
  app: ['查看应用窗口', '查看應用程式視窗', 'Checking the window', 'ウィンドウを確認中', '창 확인 중'],
};

export function computerPreview(last?: RunItem) {
  if (last?.type !== 'tool' || last.tool.toLowerCase() !== 'computer') return;
  const app = computerApplication(last);
  const src = toolImages(last).at(-1);
  if (app && src?.startsWith('data:image/')) return { ...app, src, id: last.id };
}

export function LiveWorkPreview({ session, app }: { session: string; app?: ReturnType<typeof computerPreview> }) {
  const t = useT();
  const [ratio, setRatio] = useState(2.3);
  const [frame, setFrame] = useState<BrowserFrame | null>(null);
  const [icon, setIcon] = useState<{ bundle: string; url: string }>();
  useEffect(() => desktopHost()?.computerSettings?.watchBrowser?.(session, setFrame), [session]);
  const browser = !app && frame ? browserDefinition(frame.browser) : undefined;
  const bundle = browser?.bundleId ?? app?.bundleId;
  useEffect(() => {
    let live = true;
    if (bundle) void desktopHost()?.applicationIcon?.get(bundle).then(url => {
      if (live && url?.startsWith('data:image/png;base64,')) setIcon({ bundle, url });
    }).catch(() => undefined);
    return () => { live = false; };
  }, [bundle]);

  const src = app?.src ?? (frame ? 'data:image/jpeg;base64,' + frame.jpeg : undefined);
  const name = browser?.id === 'chrome' ? 'Chrome' : browser?.name ?? app?.name;
  if (!name || !src?.startsWith('data:image/')) return null;
  const locale = ['zh-Hans','zh-Hant','en','ja','ko'].indexOf(currentLocale());
  const action = frame?.action;
  const key = !browser ? 'app' : action?.endsWith('click') ? 'click'
    : action === 'type' || action === 'form_input' ? 'type'
    : action === 'navigate' || action === 'scroll' ? action : 'page';
  const title = labels[key]![locale];
  const using = [`正在使用 ${name}`, `正在使用 ${name}`, `Using ${name}`, `${name} を使用中`, `${name} 사용 중`][locale];
  return <figure style={{ margin: '12px 0', width: 'min(360px, 100%)', padding: 12, boxSizing: 'border-box',
    border: '1px solid ' + t.border, borderRadius: 16, color: t.text2 }}>
    <figcaption style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12, fontSize: 13, lineHeight: '18px' }}>
      {icon && icon.bundle === bundle ? <img src={icon.url} width={22} height={22} alt="" /> : <ToolActivityIcon name="image" />}
      <div><div style={{ fontWeight: 500 }}>{title}</div><div style={{ color: t.text3 }}>{using}</div></div>
    </figcaption>
    <div style={{ aspectRatio: '2.3', display: 'grid', placeItems: 'center', borderRadius: 14, overflow: 'hidden', background: t.surfaceHover }}>
      <div style={{ position: 'relative', width: Math.min(100, 100 * ratio / 2.3) + '%', aspectRatio: String(ratio) }}>
        <img alt={title} src={src} decoding="async" draggable={false} onLoad={({ currentTarget }) =>
          setRatio(currentTarget.naturalWidth / currentTarget.naturalHeight)}
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain' }} />
        {browser && frame?.cursor && <svg aria-hidden="true" width="12" height="15" viewBox="0 0 12 15"
          style={{ position: 'absolute', left: frame.cursor.x * 100 + '%', top: frame.cursor.y * 100 + '%', pointerEvents: 'none' }}>
          <path d="M1 1L11 8L6 8L3 13Z" fill="#222" stroke="white" strokeLinejoin="round" />
        </svg>}
      </div>
    </div>
  </figure>;
}
