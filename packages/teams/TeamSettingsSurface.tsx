import { useCallback, useContext, useEffect, useId, useState, type ReactNode } from 'react';
import { BotPanelMount, BotPanelTarget, ChatTopbarTarget } from './ChatTopbar';
import type { TeamSettingsSection } from './TeamSettingsPage';
import type { TeamsSnapshot, TeamsWorkspace } from './workspace';
import { messageErrorText, teamsErrorText } from './errors.js';
import { useTeamsText } from './i18n.js';
import { Icon } from './ui';

export type PanelMode = 'closed' | 'docked' | 'overlay' | 'expanded' | 'dialog';
export type PanelTarget =
  | { scope: 'team'; teamId: string; section?: TeamSettingsSection }
  | { scope: 'conversation'; teamId: string; conversationId: string };
type Request = {
  target: PanelTarget; authority: string; opener?: HTMLElement; revision: number; scope?: PanelTarget['scope'];
  teamRequest?: { revision: number; section?: TeamSettingsSection };
};

interface TeamsPanelOptions {
  breakpoint?: number;
  route?: { teamId: string; conversationId: string };
  presentation?: 'drawer' | 'dialog';
}

// A settings dialog and a details drawer have separate controllers but
// share one focus target. Only the latest close in a document may restore it.
const latestPanelClose = new WeakMap<Document, symbol>();

export function useTeamsPanel(snapshot?: TeamsSnapshot, { breakpoint = 50, route, presentation = 'drawer' }: TeamsPanelOptions = {}) {
  const id = useId();
  const [surface, setSurface] = useState<HTMLDivElement | null>(null);
  const [dockable, setDockable] = useState(false);
  const [request, setRequest] = useState<Request>();
  const [expanded, setExpanded] = useState(false);
  const [destination, setDestination] = useState<{ authority: string; conversationId: string }>();
  const team = snapshot?.team;
  const authority = team ? JSON.stringify([snapshot?.uid, team.id, team.generation]) : '';
  const current = request?.authority === authority ? request : undefined;
  const target = current?.target;
  const scope = !snapshot?.conversation ? 'team' : current?.scope ?? target?.scope ?? 'conversation';
  const routeReady = !route || route.teamId === team?.id && route.conversationId === (snapshot?.conversation?.id ?? '');
  const open = !!target && routeReady && (target.scope === 'team' ||
    target.conversationId === snapshot?.selectedConversationId && target.conversationId === snapshot?.conversation?.id);
  const modal = presentation === 'dialog';
  const mode: PanelMode = !open ? 'closed' : modal ? 'dialog' : !dockable ? 'overlay' : expanded ? 'expanded' : 'docked';

  useEffect(() => {
    const view = surface?.ownerDocument.defaultView;
    if (!surface || !view || modal) return;
    const workspace = breakpoint === 69 ? surface.closest('.teams-web-body') ?? surface : surface;
    const measure = () => setDockable(workspace.clientWidth >= breakpoint * (parseFloat(view.getComputedStyle(surface.ownerDocument.documentElement).fontSize) || 16));
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(workspace);
    return () => observer?.disconnect();
  }, [surface, breakpoint, modal]);

  useEffect(() => {
    if (!request) return;
    const unavailable = snapshot && target?.scope === 'conversation' && snapshot.selectedConversationId !== target.conversationId
      && !snapshot.loading && !snapshot.messagingConnecting && !snapshot.offline
      && !snapshot.conversations.some(conversation => conversation.id === target.conversationId);
    if (request.authority !== authority || unavailable) {
      setRequest(previous => previous === request ? undefined : previous);
      setExpanded(false);
    }
  }, [request, authority, snapshot, target]);

  const dismiss = useCallback(() => { setRequest(undefined); setExpanded(false); }, []);
  const close = useCallback(() => {
    const focusAtClose = document.activeElement;
    const closing = Symbol();
    latestPanelClose.set(document, closing);
    dismiss();
    // A context menu item is removed before showModal can remember it.
    // Recover the originating row only if native focus restoration left
    // the document without a target and another dialog has not opened.
    if (modal && !current?.opener) return;
    const restore = (retry: boolean) => {
      if (latestPanelClose.get(document) !== closing) return;
      // A later interaction can move focus before either restoration frame.
      // Leave that target (or a newly opened dialog) in control.
      const active = document.activeElement;
      if (document.querySelector('dialog[open]')) return;
      if (active !== document.body && (modal || active !== focusAtClose)) return;
      const usable = (element?: HTMLElement | null) => element?.isConnected && element.getClientRects().length > 0 &&
        !element.closest('[inert], :disabled') && getComputedStyle(element).visibility === 'visible';
      const opener = current?.opener;
      const header = document.getElementById(id + '-opener');
      const element = usable(opener) ? opener : usable(header) ? header : undefined;
      if (element) {
        element.focus({ preventScroll: true });
        if (document.activeElement === element) return;
      }
      // A covering panel can displace a portaled header until the host commits it again.
      if (retry) { window.requestAnimationFrame(() => restore(false)); return; }
      if (modal) return;
      const row = surface?.closest('.teams-web-body, .teams-page, .chat-pane-team')?.querySelector<HTMLElement>('[aria-current="page"]');
      if (usable(row)) row?.focus({ preventScroll: true });
    };
    window.requestAnimationFrame(() => restore(true));
  }, [current, dismiss, id, modal, surface]);

  const finishNavigation = useCallback((conversationId: string) => {
    dismiss();
    setDestination(conversationId ? { authority, conversationId } : undefined);
  }, [authority, dismiss]);
  useEffect(() => {
    if (!destination) return;
    if (destination.authority !== authority) { setDestination(undefined); return; }
    if (!request && routeReady && destination.conversationId === snapshot?.conversation?.id && surface) {
      surface.querySelector<HTMLElement>('.tw-message-editor')?.focus({ preventScroll: true });
      setDestination(undefined);
    }
  }, [authority, destination, request, routeReady, snapshot?.conversation?.id, surface]);

  const show = useCallback((next: PanelTarget, opener?: HTMLElement) => {
    if (!authority || next.teamId !== team?.id) return;
    setDestination(undefined);
    setRequest(previous => {
      const session = previous?.authority === authority ? previous : undefined;
      const revision = (session?.revision ?? 0) + 1;
      const teamRequest = next.scope === 'team' ? { revision, section: next.section } : session?.teamRequest;
      return { target: next, authority, opener: opener ?? session?.opener, revision, teamRequest };
    });
  }, [authority, team?.id]);
  const setScope = useCallback((next: PanelTarget['scope']) => {
    setRequest(previous => previous ? { ...previous, scope: next } : previous);
  }, []);
  const toggle = useCallback((next: PanelTarget, opener?: HTMLElement) => {
    if (open && scope === next.scope && (next.scope === 'team' || snapshot?.conversation?.id === next.conversationId)) close();
    else show(next, opener);
  }, [open, scope, snapshot?.conversation?.id, close, show]);
  const followSelection = useCallback((teamId: string, conversationId: string) => {
    if (!current) return;
    if (!dockable || expanded) dismiss();
    else {
      setExpanded(false);
      show(conversationId ? { scope: 'conversation', teamId, conversationId } : { scope: 'team', teamId });
    }
  }, [current, dockable, expanded, dismiss, show]);

  return { id, setSurface, open, mode, covered: mode === 'overlay' || mode === 'expanded',
    target, teamRequest: current?.teamRequest, scope, setScope, hasSession: !!current, revision: current?.revision, show, toggle, close, dismiss, finishNavigation, followSelection, setExpanded };
}
export type TeamsPanel = ReturnType<typeof useTeamsPanel>;

type ConnectionProps = { snapshot: TeamsSnapshot; workspace: TeamsWorkspace; locale: string };

export function TeamConnectionNotice({ snapshot, workspace, locale }: ConnectionProps) {
  const t = useTeamsText(locale);
  const { loadError, messagingError } = snapshot;
  const error = loadError || messagingError;
  if (!error) return null;
  return <ConnectionAlert key={JSON.stringify([snapshot.uid, snapshot.selectedTeamId, !!loadError, error])}
    text={loadError ? teamsErrorText(loadError, locale) : messageErrorText(error, locale)}
    retryLabel={t(loadError ? 'common_retry' : 'teams_reconnect')} closeLabel={snapshot.team ? t('common_close') : undefined}
    retry={() => loadError ? void workspace.refresh() : workspace.reconnect()} />;
}

function ConnectionAlert({ text, retryLabel, closeLabel, retry }: {
  text: string; retryLabel: string; closeLabel?: string; retry(): void;
}) {
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;
  return <div className="tw-scope tw-connection-notice" role="alert">
    <span>{text}</span>
    <button type="button" className="tw-link" onClick={retry}>{retryLabel}</button>
    {closeLabel ? <button type="button" className="tw-icon-btn" aria-label={closeLabel} onClick={() => setDismissed(true)}><Icon name="x" /></button> : null}
  </div>;
}

/** The panel is a sibling so covering the conversation never disables the panel. */
export function TeamSettingsSurface({ controller, panel, children, connection }: {
  connection?: ConnectionProps;
  controller: TeamsPanel; panel?: ReactNode; children: ReactNode;
}) {
  const topbar = useContext(ChatTopbarTarget);
  const [botPanel, setBotPanel] = useState<HTMLDivElement | null>(null);
  return <div ref={controller.setSurface} className="tw-settings-surface" data-panel-mode={controller.mode}>
    <div className="tw-settings-underlay" data-settings-covered={controller.covered} {...(controller.covered ? { inert: '' } : {})}>
      <BotPanelTarget.Provider value={botPanel && { target: botPanel, dismissOverlay: controller.covered ? controller.dismiss : undefined }}>
        <ChatTopbarTarget.Provider value={controller.covered ? null : topbar}>{children}</ChatTopbarTarget.Provider>
      </BotPanelTarget.Provider>
    </div>
    <BotPanelMount.Provider value={setBotPanel}>{panel}</BotPanelMount.Provider>
    {connection ? <TeamConnectionNotice {...connection} /> : null}
  </div>;
}
