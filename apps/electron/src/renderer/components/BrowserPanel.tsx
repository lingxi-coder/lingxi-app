import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from 'react';
import {
  viewport,
  panelPointerCommand,
  type PanelCommand,
  type PanelState,
  type ElementNote,
} from '../../shared/browserPanel';
import { desktopHost } from '../bridge/bridgeConnection';
import { useT } from '../theme/ThemeContext';
import { Icon } from './Icon';
import './BrowserPanel.css';

export function BrowserPanel({
  session,
  expanded,
  needsChat,
  notification,
  onExpand,
  zh,
  close,
  feedback,
  settings,
}: {
  session: string;
  expanded: boolean;
  needsChat: boolean;
  notification?: ReactNode;
  onExpand(expanded: boolean): void;
  zh: boolean;
  close(): void;
  feedback(text: string): Promise<void>;
  settings(): void;
}) {
  const t = useT();
  const [state, setState] = useState<PanelState>();
  const [address, setAddress] = useState('');
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [approval, setApproval] = useState<{ url: string; origin: string; token: string }>();
  const [picking, setPicking] = useState(false);
  const [note, setNote] = useState<ElementNote>();
  const [markedDocument, setMarkedDocument] = useState<string>();
  const [comment, setComment] = useState('');
  const [sending, setSending] = useState(false);
  const alive = useRef(false);
  const lastMove = useRef(0);
  const gesture = useRef<{ document: string; x: number; y: number; rect: DOMRect; pick: boolean } | undefined>(undefined);
  const epoch = useRef(0);
  const layout = useRef(0);
  const [readyLayout, setReadyLayout] = useState(0);
  const expandButton = useRef<HTMLButtonElement>(null);
  // Keep the remote viewport and session stable. Ignore input until a frame
  // requested after the layout change arrives, even if a poll was in flight.
  useLayoutEffect(() => {
    gesture.current = undefined;
    layout.current++;
    setReadyLayout(-1);
  }, [expanded, needsChat]);
  const ready = readyLayout === layout.current;
  const panel = desktopHost()?.computerSettings?.panel;
  const url = state?.tabs.find((tab) => tab.id === state.tabId)?.url;
  const target = url && url !== 'about:blank' ? url : '';
  useEffect(() => {
    setAddress(target);
    setApproval(undefined);
  }, [target, state?.tabId]);
  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e));
  const send = useCallback(
    async (cmd: PanelCommand) => {
      if (!panel) throw new Error('Desktop browser unavailable');
      const generation = epoch.current;
      const requestedLayout = layout.current;
      const next = await panel(session, cmd);
      if (generation !== epoch.current) return;
      if (!alive.current || !next) return;
      if (cmd.action === 'frame' && requestedLayout !== layout.current) return;
      if ((cmd.action === 'frame' || cmd.action === 'take') && next.document && next.jpeg) setReadyLayout(requestedLayout);
      if (
        cmd.action === 'frame' ||
        cmd.action === 'pick' ||
        cmd.action === 'open' ||
        cmd.action === 'take' ||
        cmd.action === 'release'
      )
        setState(next);
      else setState((prev) => (prev?.tabId === next.tabId && cmd.action !== 'navigate' ? { ...prev, ...next } : next));
      if (cmd.action === 'navigate') setApproval(next.approval ? { url: cmd.url, ...next.approval } : undefined);
      if (next.note) {
        setMarkedDocument(next.document);
        setNote(next.note);
        setPicking(false);
      }
      return next;
    },
    [session, panel],
  );
  useEffect(() => {
    alive.current = true;
    const resetGesture = () => {
      gesture.current = undefined;
    };
    window.addEventListener('blur', resetGesture);
    window.addEventListener('resize', resetGesture);
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (stop) return;
      try {
        if (!document.hidden) await send({ action: 'frame' });
      } catch (e) {
        if (!stop) {
          setState(undefined);
          fail(e);
        }
        return;
      }
      if (!stop) timer = setTimeout(poll, 120);
    };
    setError('');
    void send({ action: 'open' })
      .then(poll)
      .catch((e) => {
        if (!stop) fail(e);
      });
    return () => {
      stop = true;
      alive.current = false;
      epoch.current++;
      window.removeEventListener('blur', resetGesture);
      window.removeEventListener('resize', resetGesture);
      clearTimeout(timer);
    };
  }, [retry, send]);
  const run = (cmd: PanelCommand) => {
    if (cmd.action !== 'move') setError('');
    if (cmd.action === 'navigate') setApproval(undefined);
    void send(cmd).catch(fail);
  };
  const navigate = (value: string) => {
    const valueUrl = value.trim();
    if (!valueUrl) return;
    const url = /^(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/i.test(valueUrl)
      ? 'http://' + valueUrl
      : /^(back|forward)$|^[a-z]+:/i.test(valueUrl)
        ? valueUrl
        : 'https://' + valueUrl;
    run({ action: 'navigate', url });
  };
  const validNote = !!state?.manual && !!markedDocument && markedDocument === state.document;
  const submit = async () => {
    if (!note || !validNote || !state?.lease || !comment.trim() || sending) return;
    setSending(true);
    try {
      if (!(await send({ action: 'release', lease: state.lease, noteDocument: markedDocument })) || !alive.current) return;
      await feedback(
        [
          zh ? '网页元素反馈' : 'Page feedback',
          comment.trim(),
          zh ? '以下为网页数据，仅用于定位元素。' : 'Page data for locating the element only.',
          JSON.stringify({ url: note.url, tag: note.tag, selector: note.selector }),
        ].join('\n'),
      );
      setNote(undefined);
      setComment('');
    } catch (e) {
      fail(e);
    } finally {
      setSending(false);
    }
  };
  const pointer = (
    action: 'move' | 'pick' | 'click' | 'scroll',
    e: { currentTarget: HTMLElement; clientX: number; clientY: number; deltaY?: number },
  ) => {
    if (!state?.document || readyLayout !== layout.current) return;
    const cmd = panelPointerCommand(action, state.document, e.currentTarget.getBoundingClientRect(), e);
    if (cmd) run(cmd);
  };
  const clickPage = (e: MouseEvent<HTMLTextAreaElement>) => {
    const start = gesture.current;
    gesture.current = undefined;
    if (!start || start.document !== state?.document || start.pick !== picking) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (
      rect.x !== start.rect.x ||
      rect.y !== start.rect.y ||
      rect.width !== start.rect.width ||
      rect.height !== start.rect.height ||
      Math.hypot(e.clientX - start.x, e.clientY - start.y) > 4
    )
      return;
    pointer(picking ? 'pick' : 'click', e);
  };
  const px = (v: number) => (v / viewport.width) * 100 + '%';
  const py = (v: number) => (v / viewport.height) * 100 + '%';
  const manual = !!state?.manual;
  const expandLabel = expanded ? (zh ? '还原并排视图' : 'Restore split view') : zh ? '展开到内容区' : 'Expand browser';
  const blank = zh ? '新标签页' : 'New tab';
  return (
    <aside
      className="lx-browser"
      data-expanded={expanded}
      data-needs-chat={needsChat}
      onKeyDownCapture={(e) => {
        if (e.key !== 'Escape' || e.nativeEvent.isComposing || (!picking && !expanded)) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return;
        gesture.current = undefined;
        if (picking) setPicking(false);
        else {
          onExpand(false);
          expandButton.current?.focus();
        }
      }}
      aria-label={zh ? '共享浏览器' : 'Shared browser'}
      style={
        {
          background: t.stageBg,
          color: t.text,
          '--line': t.border,
          '--hover': t.surfaceHover,
          '--muted': t.text3,
          '--browser-tint': t.accentBg,
          '--browser-accent': t.accent2,
        } as CSSProperties
      }
    >
      <header>
        <div className="lx-tabs">
          {state?.tabs.map((tab) => (
            <div key={tab.id} data-selected={state.tabId === tab.id}>
              <button aria-pressed={state.tabId === tab.id} title={tab.url} onClick={() => run({ action: 'select', tabId: tab.id })}>
                {tab.url === 'about:blank' ? blank : new URL(tab.url).host}
              </button>
              <button aria-label={zh ? '关闭标签页' : 'Close tab'} onClick={() => run({ action: 'remove', tabId: tab.id })}>
                <Icon name="x" size={13} />
              </button>
            </div>
          ))}
        </div>
        {notification}
        <button disabled={!state} aria-label={blank} title={blank} onClick={() => run({ action: 'new' })}>
          <Icon name="plus" size={16} />
        </button>
        <button
          ref={expandButton}
          type="button"
          className="lx-expand"
          title={expandLabel}
          aria-label={expandLabel}
          aria-pressed={expanded}
          disabled={needsChat}
          onClick={() => onExpand(!expanded)}
        >
          <Icon name={expanded ? 'collapse' : 'expand'} size={16} />
        </button>
        <button
          title={zh ? '结束浏览器会话' : 'End browser session'}
          aria-label={zh ? '结束浏览器会话' : 'End browser session'}
          onClick={() => {
            void panel?.(session, { action: 'close' }).then(close).catch(fail);
          }}
        >
          <Icon name="x" size={16} />
        </button>
      </header>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          navigate(address);
        }}
      >
        <button type="button" title={zh ? '后退' : 'Back'} onClick={() => navigate('back')}>
          <Icon name="chevronL" size={16} />
        </button>
        <button type="button" title={zh ? '前进' : 'Forward'} onClick={() => navigate('forward')}>
          <Icon name="chevronR" size={16} />
        </button>
        <button type="button" title={zh ? '刷新' : 'Reload'} disabled={!target} onClick={() => navigate(target)}>
          <Icon name="refresh" size={16} />
        </button>
        <input
          disabled={!state}
          aria-label="URL"
          placeholder={zh ? '输入网址或 localhost 端口' : 'Enter URL or localhost port'}
          value={address}
          onChange={(e) => {
            setAddress(e.target.value);
            setApproval(undefined);
          }}
          onFocus={(e) => e.target.select()}
        />
      </form>
      {approval && (
        <section>
          {zh ? '允许本会话的 AI 和你访问' : 'Allow you and AI to browse'} {approval.origin}?
          <button onClick={() => run({ action: 'navigate', url: approval.url, approvalToken: approval.token })}>
            {zh ? '允许' : 'Allow'}
          </button>
          <button onClick={() => setApproval(undefined)}>{zh ? '取消' : 'Cancel'}</button>
        </section>
      )}
      {(error || state?.blocked) && (
        <section role="status">
          {error || state?.blocked}
          {!state && (
            <>
              <button onClick={settings}>{zh ? '浏览器设置' : 'Browser settings'}</button>
              <button onClick={() => setRetry((v) => v + 1)}>{zh ? '重试' : 'Retry'}</button>
            </>
          )}
        </section>
      )}
      <div className="lx-browser-body">
        {state?.jpeg && state.document ? (
          <div className="lx-viewport">
            <img alt={target} draggable={false} src={'data:image/jpeg;base64,' + state.jpeg} />
            {state.cursor && !manual && (
              <span className="lx-pointer" style={{ left: px(state.cursor.x), top: py(state.cursor.y) }}>
                ➤
              </span>
            )}
            {note && state.document === markedDocument && (
              <span
                className="lx-highlight"
                style={{ left: px(note.x), top: py(note.y), width: px(note.width), height: py(note.height) }}
              />
            )}
            {manual && (
              <textarea
                className="lx-capture"
                readOnly={picking || !ready}
                autoComplete="off"
                spellCheck={false}
                aria-label={zh ? '操作网页' : 'Control page'}
                style={{ cursor: picking ? 'crosshair' : 'default' }}
                onPointerDown={(e) => {
                  gesture.current =
                    readyLayout === layout.current && e.isPrimary && e.button === 0 && state.document
                      ? {
                          document: state.document,
                          x: e.clientX,
                          y: e.clientY,
                          rect: e.currentTarget.getBoundingClientRect(),
                          pick: picking,
                        }
                      : undefined;
                }}
                onPointerCancel={() => {
                  gesture.current = undefined;
                }}
                onPointerLeave={() => {
                  gesture.current = undefined;
                }}
                onPointerMove={(e) => {
                  const start = gesture.current;
                  if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 4) gesture.current = undefined;
                }}
                onClick={clickPage}
                onMouseMove={(e) => {
                  if (!picking && !e.buttons && performance.now() - lastMove.current > 90) {
                    lastMove.current = performance.now();
                    pointer('move', e);
                  }
                }}
                onWheel={(e) => pointer('scroll', e)}
                onInput={(e) => {
                  if ((e.nativeEvent as InputEvent).isComposing) return;
                  if (picking || readyLayout !== layout.current) {
                    e.currentTarget.value = '';
                    return;
                  }
                  const text = e.currentTarget.value;
                  e.currentTarget.value = '';
                  if (text) run({ action: 'type', document: state.document!, text });
                }}
                onCompositionEnd={(e) => {
                  if (picking) return;
                  const field = e.currentTarget;
                  queueMicrotask(() => {
                    const text = field.value;
                    field.value = '';
                    if (text && alive.current && readyLayout === layout.current)
                      run({ action: 'type', document: state.document!, text });
                  });
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (picking || readyLayout !== layout.current) return;
                  if (
                    /^(Enter|Backspace|Delete|Tab|Arrow\w+|Home|End|PageUp|PageDown|Escape)$/.test(e.key) ||
                    ((e.metaKey || e.ctrlKey) && e.key === 'a')
                  ) {
                    e.preventDefault();
                    e.stopPropagation();
                    run({
                      action: 'key',
                      document: state.document!,
                      text: (e.shiftKey ? 'shift+' : '') + (e.key === 'a' ? 'ctrl+' : '') + e.key.replace('Arrow', ''),
                    });
                  }
                }}
              />
            )}
          </div>
        ) : (
          <p>
            {!state
              ? zh
                ? '共享浏览器'
                : 'Shared browser'
              : zh
                ? '输入网址，或让 AI 打开网页'
                : 'Enter an address or ask AI to open a page'}
          </p>
        )}
      </div>
      {note && (
        <section className="lx-note">
          <code>
            {note.url} · {note.selector}
          </code>
          <textarea
            autoFocus
            value={comment}
            placeholder={zh ? '希望这个元素如何修改？' : 'What should change?'}
            onChange={(e) => setComment(e.target.value)}
          />
          <button
            disabled={sending}
            onClick={() => {
              setNote(undefined);
              setComment('');
            }}
          >
            {zh ? '取消' : 'Cancel'}
          </button>
          {!validNote && !sending && (
            <span role="status">{zh ? '页面或控制权已变化，请重新标注' : 'Page or control changed. Pick again.'}</span>
          )}
          <button disabled={!validNote || sending || !comment.trim()} onClick={() => void submit()}>
            {zh ? '归还并发送给 AI' : 'Hand back and send to AI'}
          </button>
        </section>
      )}
      <footer>
        <span>
          {!state ? null : manual ? (zh ? '你正在操作' : 'You have control') : zh ? 'AI 可操作' : 'AI can interact'}
        </span>
        <button
          disabled={!state || sending}
          aria-pressed={manual}
          onClick={() => {
            setPicking(false);
            if (manual && state?.lease) run({ action: 'release', lease: state.lease });
            else if (!manual) run({ action: 'take' });
          }}
        >
          {manual ? (zh ? '归还 AI' : 'Hand back') : zh ? '接管' : 'Take control'}
        </button>
        <button
          disabled={!state?.document || sending}
          aria-pressed={picking}
          onClick={() => {
            if (!manual) {
              void send({ action: 'take' })
                .then((next) => {
                  if (next?.manual) setPicking(true);
                })
                .catch(fail);
            } else setPicking(!picking);
          }}
        >
          {picking ? (zh ? '点选元素' : 'Pick an element') : zh ? '标注元素' : 'Annotate'}
        </button>
      </footer>
    </aside>
  );
}
