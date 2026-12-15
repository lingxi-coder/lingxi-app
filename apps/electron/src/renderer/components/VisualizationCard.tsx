import { tr } from '../i18n/locale';
import { useI18n } from '../i18n/useI18n';
/**
 * One inline visualization in the transcript.
 *
 * The widget runs in a hardened `<webview>` (see `main/visualization.ts`):
 * its main frame is the engine's trusted shell, the author fragment sits one
 * frame deeper in an opaque-origin sandbox. This component is the shell's
 * only peer: it authorizes the mount through the main process, relays state
 * writes (compare-and-swap in the engine), sizes the webview, and turns
 * follow-up drafts into composer text. Expanding reuses the SAME webview as a
 * fixed overlay, so a widget never runs twice.
 */

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { WebviewTag } from 'electron';

import type { VisualizationContextChip, VisualizationFollowup } from '../model/runItem';
import { useT } from '../theme/ThemeContext';
import type { Tokens } from '../theme/tokens';
import { Icon } from './Icon';
import { ErrorBanner } from './ErrorBanner';
import { PublishVisualization } from './PublishVisualization.js';
import {
  MAX_ACTIVE_VISUALIZATIONS,
  MAX_GUEST_MESSAGE_CHARS,
  VISUALIZATION_GUEST_CHANNEL,
  VISUALIZATION_MAX_INLINE_HEIGHT,
  VISUALIZATION_MIN_HEIGHT,
  VISUALIZATION_PARTITION,
  VISUALIZATION_SHELL_URL,
  type VisualizationMount,
  type VisualizationReference,
  type VisualizationTheme,
} from '../../shared/visualization';

export type { VisualizationFollowup };

/** Map the app palette onto the upstream variables `visualize.css` reads. */
export function visualizationTheme(t: Tokens): VisualizationTheme {
  return {
    dark: t.dark,
    tokens: {
      '--color-background-primary': t.transcriptBg,
      '--color-background-secondary': t.surface,
      '--color-background-info': t.accentBg,
      '--color-text-primary': t.text,
      '--color-text-secondary': t.text2,
      '--color-text-info': t.accent,
      '--color-text-inverse': t.dark ? '#0d0d0d' : '#ffffff',
      '--color-text-warning': t.warn,
      '--color-border-primary': t.borderStrong,
      '--color-border-secondary': t.border,
      '--color-ring-primary': t.accent,
    },
  };
}

interface CardSlot {
  expanded: boolean;
  draining: boolean;
  start(): void;
  drain(): void;
}

// A card that re-enters during suspension gets a new request. Its old
// webview continues to count until React has actually removed the node.
const requested = new Set<CardSlot>();
const admitted = new Set<CardSlot>();

function admitWaiting() {
  for (const card of requested) {
    if (admitted.size >= MAX_ACTIVE_VISUALIZATIONS) break;
    if (admitted.has(card)) continue;
    admitted.add(card);
    card.start();
  }
}

function requestSlot(card: CardSlot) {
  requested.delete(card);
  requested.add(card);
  if (requested.size > MAX_ACTIVE_VISUALIZATIONS) {
    const oldest = [...requested].find(candidate => !candidate.expanded);
    if (oldest) {
      requested.delete(oldest);
      if (admitted.has(oldest) && !oldest.draining) {
        oldest.draining = true;
        oldest.drain();
      }
    }
  }
  admitWaiting();
}

function releaseSlot(card: CardSlot) {
  card.draining = false;
  admitted.delete(card);
  admitWaiting();
}

type ShellMessage = Record<string, unknown> & { type?: unknown; generation?: unknown };

function parseShellMessage(raw: unknown): ShellMessage | null {
  if (typeof raw !== 'string' || raw.length > MAX_GUEST_MESSAGE_CHARS) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as ShellMessage : null;
  } catch {
    return null;
  }
}

interface CardProps {
  readonly sessionId: string;
  readonly reference: VisualizationReference;
  readonly onFollowup?: (followup: VisualizationFollowup) => void;
  /** Open in the expanded overlay as soon as it mounts (tool-row "Open"). */
  readonly startExpanded?: boolean;
  readonly onClose?: () => void;
}

type Phase = 'idle' | 'loading' | 'ready' | 'unavailable' | 'crashed';
const FIRST_FRAME_MS = 8_000;
const CRASH_BACKOFF_MS = [400, 800, 1_600];
const STABLE_FRAME_MS = 20_000;

// Keep a retiring guest's listeners, token and timers separate from its successor.
export const VisualizationCard = memo(function VisualizationCard(props: CardProps) {
  const { sessionId, reference } = props;
  return <MountedVisualization key={JSON.stringify([sessionId, reference.id, reference.revision])} {...props} />;
});

function MountedVisualization({ sessionId, reference, onFollowup, startExpanded = false, onClose }: CardProps) {
  const t = useT();
  useI18n();
  const theme = useMemo(() => visualizationTheme(t), [t]);
  const container = useRef<HTMLDivElement | null>(null);
  const panel = useRef<HTMLDialogElement | null>(null);
  const expandButton = useRef<HTMLButtonElement | null>(null);
  const webview = useRef<WebviewTag | null>(null);
  const mount = useRef<VisualizationMount | null>(null);
  const suspension = useRef<{
    timer: number;
    after: () => void;
    finish: (failed: boolean) => void;
  } | null>(null);
  const [saveFailed, setSaveFailed] = useState(false);
  const [active, setActive] = useState(false);
  const [phase, setPhase] = useState<Phase>('idle');
  const [height, setHeight] = useState(VISUALIZATION_MIN_HEIGHT * 4);
  const [clamped, setClamped] = useState(false);
  const [expanded, setExpanded] = useState(startExpanded);
  const [title, setTitle] = useState('');
  const [attempt, setAttempt] = useState(0);
  const failures = useRef(0);
  const mountRequest = useRef(0);
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const themeRef = useRef(theme);
  themeRef.current = theme;

  const post = useCallback((message: Record<string, unknown>) => {
    const view = webview.current;
    if (!view) return;
    try {
      view.send(VISUALIZATION_GUEST_CHANNEL, JSON.stringify(message));
    } catch {
      // The guest is gone; the crash path remounts it.
    }
  }, []);

  const retire = useCallback(() => {
    mountRequest.current++;
    const current = mount.current;
    window.clearTimeout(suspension.current?.timer);
    suspension.current = null;
    mount.current = null;
    if (current) void window.lingxi?.visualization.unmount(sessionId, current.token).catch(() => undefined);
  }, [sessionId]);

  // Keep the bridge and token live through the shell's 1.5 s drain window.
  const suspend = useCallback((after: () => void) => {
    const current = mount.current;
    if (!current) { after(); return; }
    if (suspension.current) {
      suspension.current.after = after;
      return;
    }
    const finish = (failed: boolean) => {
      const pending = suspension.current;
      if (!pending || current !== mount.current) return;
      retire();
      if (failed && webview.current) setSaveFailed(true);
      pending.after();
    };
    suspension.current = { after, finish, timer: window.setTimeout(() => finish(true), 1_600) };
    post({ type: 'suspend', generation: current.generation });
  }, [post, retire]);

  const slot = useMemo<CardSlot>(() => ({
    expanded: false,
    draining: false,
    start() {
      setPhase('loading');
      setActive(true);
    },
    drain() {
      suspend(() => {
        setPhase('idle');
        setActive(false);
        // Also commit a release if admission and eviction were batched.
        setAttempt(value => value + 1);
      });
    },
  }), [suspend]);

  useLayoutEffect(() => {
    if (!active && slot.draining) releaseSlot(slot);
  }, [active, attempt, slot]);

  useEffect(() => () => {
    requested.delete(slot);
    releaseSlot(slot);
  }, [slot]);

  useEffect(() => {
    slot.expanded = expanded;
    if (expanded || (admitted.has(slot) && !slot.draining)) requestSlot(slot);
  }, [expanded, slot]);

  // Mount only while near the viewport.
  useEffect(() => {
    if (startExpanded) return;
    const node = container.current;
    if (!node) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.at(-1)?.isIntersecting) requestSlot(slot);
      else if (!slot.expanded && (!admitted.has(slot) || slot.draining)) requested.delete(slot);
    }, { rootMargin: '600px 0px' });
    observer.observe(node);
    return () => {
      observer.disconnect();
      observer.takeRecords();
    };
  }, [slot, startExpanded]);

  // Theme follows the app without remounting.
  useEffect(() => {
    if (mount.current) post({ type: 'theme', generation: mount.current.generation, theme });
  }, [theme, post]);

  const setExpandedState = useCallback((next: boolean) => {
    if (!next && onClose) {
      suspend(onClose);
      return;
    }
    setExpanded(next);
    if (mount.current) post({ type: 'expanded', generation: mount.current.generation, expanded: next });
  }, [post, onClose, suspend]);

  // The same panel enters the top layer: no second widget, lost state or
  // transcript stacking context. Native dialogs also contain keyboard focus.
  useEffect(() => {
    const dialog = panel.current;
    if (!dialog) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog.close();
    if (expanded) {
      dialog.showModal();
      expandButton.current?.focus();
    } else {
      // show() runs dialog focusing steps even when non-modal. An inline
      // result arriving while the user types must not steal composer focus.
      dialog.setAttribute('open', '');
    }
    return () => {
      dialog.close();
      if (expanded && previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [expanded]);

  const crashed = useCallback(() => {
    if (suspension.current) suspension.current.finish(true);
    else setPhase('crashed');
  }, []);

  const handleShellMessage = useCallback(async (message: ShellMessage) => {
    const current = mount.current;
    if (message.type === 'shell.ready') {
      if (slot.draining || suspension.current) return;
      const view = webview.current;
      retire();
      const request = mountRequest.current;
      setPhase('loading');
      const ticket = await (window.lingxi?.visualization.mount(
        sessionId, reference, themeRef.current, navigator.language || 'en', expandedRef.current,
      ) ?? Promise.resolve(null)).catch(() => null);
      if (!view || webview.current !== view || request !== mountRequest.current || slot.draining) {
        if (ticket) void window.lingxi?.visualization.unmount(sessionId, ticket.token).catch(() => undefined);
        return;
      }
      if (!ticket) {
        setPhase('unavailable');
        return;
      }
      mount.current = ticket;
      setTitle(ticket.title);
      post({
        type: 'mount',
        generation: ticket.generation,
        docUrl: ticket.docUrl,
        title: ticket.title,
        maxHeight: VISUALIZATION_MAX_INLINE_HEIGHT,
        expanded: expandedRef.current,
      });
      return;
    }
    if (!current || message.generation !== current.generation) return;
    switch (message.type) {
      case 'ready':
        setPhase('ready');
        break;
      case 'resize':
        if (typeof message.height === 'number' && Number.isFinite(message.height)) {
          setHeight(Math.max(VISUALIZATION_MIN_HEIGHT, Math.min(VISUALIZATION_MAX_INLINE_HEIGHT, Math.ceil(message.height))));
          setClamped(message.clamped === true);
        }
        break;
      case 'state.save': {
        const { requestId, baseVersion, modelContent, privateContent } = message;
        if (!Number.isSafeInteger(requestId) || !Number.isSafeInteger(baseVersion)
          || typeof modelContent !== 'string' || typeof privateContent !== 'string') return;
        const write = window.lingxi?.visualization.writeState(
          sessionId, current.token, current.generation, baseVersion as number, modelContent, privateContent,
        ) ?? Promise.reject(new Error('host unavailable'));
        const result = await write.catch(() => ({ saved: false, version: 0, reason: 'unavailable' as string }));
        if (mount.current !== current) return;
        if (!webview.current) {
          // A forced React teardown can destroy the view before its reply.
          // The host write has settled, so the token can now be released.
          suspension.current?.finish(!result.saved);
          return;
        }
        post(result.saved
          ? { type: 'state.saved', generation: current.generation, requestId, version: result.version }
          : { type: 'state.rejected', generation: current.generation, requestId, reason: result.reason ?? 'rejected', state: 'currentState' in result ? result.currentState ?? null : null });
        break;
      }
      case 'followup.draft':
        if (typeof message.text === 'string' && message.text.trim()) {
          onFollowup?.({ text: message.text, reference, title: current.title });
        }
        break;
      case 'expand.request':
        setExpandedState(true);
        break;
      case 'crashed':
        crashed();
        break;
      case 'suspended':
        suspension.current?.finish(message.saveFailed === true || message.timedOut === true);
        break;
      case 'error':
      default:
        break;
    }
  }, [sessionId, reference, post, retire, onFollowup, setExpandedState, crashed, slot]);

  // Wire the guest once it is in the DOM.
  const showingGuest = active && phase !== 'unavailable' && phase !== 'crashed';
  useEffect(() => {
    const view = webview.current;
    if (!view || !showingGuest) return;
    let guestId: number | null = null;
    const onMessage = (event: Electron.IpcMessageEvent) => {
      if (event.channel !== VISUALIZATION_GUEST_CHANNEL) return;
      const message = parseShellMessage(event.args[0]);
      if (message) void handleShellMessage(message);
    };
    const onDomReady = () => {
      try {
        guestId = view.getWebContentsId();
      } catch {
        guestId = null;
      }
    };
    const onFail = () => crashed();
    view.addEventListener('ipc-message', onMessage);
    view.addEventListener('dom-ready', onDomReady);
    view.addEventListener('did-fail-load', onFail);
    // Prop callbacks can change while the same guest remains mounted; that
    // guest will not emit dom-ready again just because listeners reattach.
    onDomReady();
    const unsubscribe = window.lingxi?.visualization.onGuestEvent((event) => {
      if (guestId === null || event.webContentsId !== guestId) return;
      if (event.reason === 'crashed') crashed();
      if (event.reason === 'escape' && expandedRef.current) setExpandedState(false);
    });
    return () => {
      view.removeEventListener('ipc-message', onMessage);
      view.removeEventListener('dom-ready', onDomReady);
      view.removeEventListener('did-fail-load', onFail);
      unsubscribe?.();
    };
  }, [showingGuest, attempt, handleShellMessage, setExpandedState, crashed]);

  // The shell or its nested document may load without ever replying.
  // Scope deadlines to this guest, not to callback or theme identity.
  useLayoutEffect(() => {
    if (!active) return;
    let timer: number;
    if (phase === 'loading') {
      timer = window.setTimeout(() => {
        if (suspension.current) return;
        retire();
        setPhase('unavailable');
      }, FIRST_FRAME_MS);
    } else if (phase === 'ready') {
      timer = window.setTimeout(() => { failures.current = 0; }, STABLE_FRAME_MS);
    } else if (phase === 'crashed') {
      if (suspension.current) { suspension.current.finish(true); return; }
      retire();
      const delay = CRASH_BACKOFF_MS[failures.current];
      if (delay === undefined) { setPhase('unavailable'); return; }
      timer = window.setTimeout(() => {
        failures.current++;
        setPhase('loading');
        setAttempt(value => value + 1);
      }, delay);
    } else return;
    return () => window.clearTimeout(timer);
  }, [active, attempt, phase, retire]);

  // A parent can remove the whole transcript without a close event. Ask
  // before refs detach and allow an already dispatched host write to finish.
  useLayoutEffect(() => () => {
    suspend(() => {});
  }, [suspend]);

  const unavailable = phase === 'unavailable';
  const pending = phase !== 'ready';
  const label = title || tr("visualization_label");
  const variables = {
    '--viz-background': t.transcriptBg,
    '--viz-muted-background': t.surfaceHover,
    '--viz-border': t.border,
    '--viz-text': t.text,
    '--viz-muted': t.text3,
    '--viz-focus': t.accent,
    '--viz-shadow': t.windowShadow,
  } as CSSProperties;

  return (
    <div ref={container} className="visualization-card" data-visualization-id={reference.id}
      style={{ ...variables, minHeight: expanded ? height + 45 : undefined }}>
      {saveFailed && <ErrorBanner bridge={{
        error: tr('settings_provider_save_failed_fmt', label),
        clearError: () => setSaveFailed(false),
      }} />}
      <dialog ref={panel} className="visualization-panel" data-expanded={expanded} data-clamped={clamped}
        role={expanded ? 'dialog' : 'group'} aria-modal={expanded || undefined} aria-label={label}
        onCancel={(event) => { event.preventDefault(); setExpandedState(false); }}
        onClick={(event) => {
          if (!expanded || event.target !== event.currentTarget) return;
          const bounds = event.currentTarget.getBoundingClientRect();
          if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) setExpandedState(false);
        }}>
        <header className="visualization-toolbar">
          <span className="visualization-glyph" aria-hidden="true"><Icon name="visualization" size={16} /></span>
          <span className="visualization-title" title={label}>{label}</span>
          {phase === 'ready' && <PublishVisualization key={sessionId + ':' + reference.id + ':' + reference.revision}
            sessionId={sessionId} reference={reference} />}
          <button ref={expandButton} type="button" className="visualization-action"
            onClick={() => setExpandedState(!expanded)}
            aria-label={expanded ? tr("desktop_ui_close_visualization") : tr("visualization_expand")}
            title={expanded ? tr("visualization_close") : tr("chat_run_expand")}>
            <Icon name={expanded ? 'x' : 'expand'} size={16} />
          </button>
        </header>
        <div className="visualization-content" aria-busy={pending && !unavailable}
          style={{ height: expanded ? undefined : pending ? Math.max(128, height) : height }}>
          {showingGuest && <webview
            key={attempt}
            ref={(node: WebviewTag | null) => { webview.current = node; }}
            src={VISUALIZATION_SHELL_URL}
            partition={VISUALIZATION_PARTITION}
            style={{ display: 'flex', width: '100%', height: '100%', border: 0, visibility: pending ? 'hidden' : 'visible' }}
          />}
          {(pending || !active) && <div className="visualization-state" role="status">
            <Icon name={unavailable ? 'info' : 'visualization'} size={20} />
            <span>{unavailable ? tr("desktop_ui_visualization_missing")
              : phase === 'crashed' ? tr("desktop_ui_visualization_reloading") : tr("visualization_loading")}</span>
            {unavailable && <button type="button" className="visualization-retry" onClick={() => {
              failures.current = 0;
              retire(); setPhase('loading'); setAttempt((value) => value + 1);
            }}>{tr("desktop_ui_retry")}</button>}
          </div>}
        </div>
      </dialog>
    </div>
  );
}

/** A slot whose reference line is still streaming. */
export function VisualizationPlaceholder() {
  const t = useT();
  useI18n();
  return (
    <div className="visualization-card visualization-pending" aria-busy="true"
      style={{ borderColor: t.border, color: t.text3 }}>
      <Icon name="visualization" size={18} />
      <span>{tr("visualization_preparing")}</span>
    </div>
  );
}

/** A widget whose revision could not be published or was removed. */
export function VisualizationUnavailable() {
  const t = useT();
  useI18n();
  return (
    <div className="visualization-card visualization-unavailable" role="note"
      style={{ borderColor: t.border, color: t.text3 }}>
      <Icon name="info" size={18} />
      <span>{tr("visualization_unavailable")}</span>
    </div>
  );
}

/** The widget a user message followed up on, shown above its bubble. */
export function VisualizationContextBadge({ chip, onDismiss }: { chip: VisualizationContextChip; onDismiss?: () => void }) {
  const t = useT();
  useI18n();
  return (
    <span className="visualization-context-chip" title={tr('desktop_ui_visualization_about', chip.title)}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: 320, borderRadius: 999, border: `1px solid ${t.border}`,
        background: t.surface, color: t.text2, fontSize: 12, padding: '2px 8px' }}>
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{chip.title || tr("visualization_label")}</span>
      {onDismiss && (
        <button type="button" onClick={onDismiss} aria-label={tr("visualization_remove_context")}
          style={{ border: 0, background: 'transparent', color: t.text3, cursor: 'pointer', padding: 0, fontSize: 12 }}>×</button>
      )}
    </span>
  );
}
