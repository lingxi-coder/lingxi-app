import { desktopFeatures } from '../../shared/releaseFeatures.js';
import { SendFailureNotice } from '../../../../../packages/chat-ui/SendFailureNotice';
import { ComposerActionIcon, ComposerEditor, ComposerSurface, ComposerToolbar } from '../../../../../packages/chat-ui/ComposerSurface';
import { PermissionMenuChoice } from '../../../../../packages/chat-ui/PermissionMenuChoice';
import { CommandResultPanel } from './CommandResultPanel';
import './CommandResultPanel.css';
import { sidebarCatalogLoader } from '../bridge/bridgeRuntimeState';
import { providerAccountUnavailableReasons } from '../bridge/credentialRecovery';
import { reasoningSelectionLabel } from '../model/reasoningLabel';
import { tr } from '../i18n/locale';
import { unreadBadgeText } from '../bridge/teamsUnread';
import { assistantInboxActivity } from '../bridge/inboxAssistantReading';
import type { useProjectAssistantReads } from '../bridge/useDesktopInbox';
import type { InboxItem } from '../../../../../packages/inbox/contracts';
import { AgentAvatar } from './AgentAvatar';
import { SidebarAccountMenu } from './SidebarAccountMenu';
import { SidebarModelButton } from './SidebarModelButton';
import { DesktopIcon } from './DesktopIcon';
import { DatasetGlyph } from './LocalAppsSidebar';
import './HomeViews.css';
import './BotReplyPlayback.css';
import { ImagePreview } from './ImagePreview';
import { localAppAuthoringPrompt, localAppDraftDisposition, type LocalAppDraft } from '../bridge/localAppChat';
import { NeedsInputBadge, sessionNeedsInput } from './NeedsInputBadge';
import { voiceSelection } from '../audio/voiceAccounts';
import { composerVoice, type ComposerGuidance, type FlowOperation } from '../audio/composerVoice';
import { DictationRun } from '../audio/dictationRun';
import { botVoiceProblemLabel, type BotVoiceProblem } from '../audio/botVoiceStatus';
import { blockedAudioGuidance, realtimeAudioGuidance, quotaGuidance, canStartAudio, voiceStateAfterAudioFailure, audioSetupGuidance } from '../audio/audioFeatureGate';
import { BotReplyPlayer, type BotSpeechState, type BotSpeechEnvironment } from '../audio/botReplyPlayer';
import { defaultBotVoice, resolveBotVoice } from '../../shared/botVoice';
import type { BotUi } from '../../shared/bots';
import { BotSpeechTools } from './BotSpeechTools';
import { startDesktopTeamVoice } from './DesktopTeamVoice';
import { RecordedTurnButton, type RecordingReview } from './RecordedTurnButton';
import { chatRecordingDestination, recordingDestination, type RecordedTurn } from '../../shared/realtimeAudio';
import { DictationRecorderBar } from './DictationRecorderBar';
export { DictationRecorderBar } from './DictationRecorderBar';
import { AudioSetupGuide } from './AudioSetupGuide';
import { ComposerSlashArgumentHint } from './ComposerSlashArgumentHint';
import { resolveNativeAudioRoute } from '../../shared/nativeAudioRoute';
import { defaultNativeAudioSnapshot } from '../../shared/nativeAudio';
import { SESSION_PICKER_EVENT, type SessionMetadataSelection, type SessionOpenSelection } from '../../shared/sessionWorkspace';
import { composerGoalState } from './goalPresentation';
import { isGoalClearCommand } from '../../shared/clientCommands.js';
import { GoalStatus } from './GoalStatus';
import { SessionStorageNotice } from './SessionStorageNotice';
import { createPortal } from 'react-dom';
import { DragDropProvider, DragOverlay, type DragEndEvent } from '@dnd-kit/react';
import { isSortable, useSortable } from '@dnd-kit/react/sortable';
import { PointerActivationConstraints, PointerSensor } from '@dnd-kit/dom';
import { ContextWindow } from './ContextWindow';
import { FusionStrategyPicker } from './FusionStrategyPicker';
import { FUSION_AVAILABLE, unavailableFusionCommand } from '../../shared/fusionAvailability';
import { chooseFusionStrategy, fusionInvocation } from '../../shared/fusionStrategy';
import { parseFusionCatalog } from './settings/pages/FusionCatalog';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ClipboardEvent,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import type {
  ImageRefDto,
  FusionStrategyRefDto,
  ModelDetailsDto,
  ReasoningSelectionDto,
  SessionRowDto,
} from '@lingxi/bridge-client';

import type { DesktopTurnToken, UseBridge } from '../bridge/bridgeTypes.js';
import { requiresMainChat } from '../../shared/sideTask';
import type { SideChatsController } from '../bridge/useSideChats';
import { isPermissionModeId } from '../../shared/permission';
import { sideCreationInput } from '../bridge/sideChatState';
import { isSideQuestionCommand } from '../bridge/sideQuestion';
import type { ContextSummarySnapshot } from '../bridge/conversation';
import { matchesComposerSubmission, type ComposerSubmissionSnapshot } from '../bridge/composerSubmission';
import { restoreSlashDraftAfterTerminalError, type SlashDraftRecoverySnapshot } from '../bridge/slashDraftRecovery.js';
import type { SlashCommandTerminalResult } from '../bridge/slashCommandTerminals.js';
import type { NativeAudioApi } from '../bridge/lingxi';
import { orderedTasks } from '../bridge/desktopState';
import { runningSubagentIds } from '../bridge/runtimeCenterState';
import { useT } from '../theme/ThemeContext';
import {
  activeFileMention,
  promptWithFileMentions,
} from '../../shared/fileMentions';
import { imageFileToAttachment, type ImageAttachment } from '../bridge/imageInput';
import {
  activeSlashCommand,
  filterSlashCommands,
  moveSlashSelectionIndex,
  reconcileSlashSelectionIndex,
  renderDesktopSlashHelp,
  slashCommandText,
  slashMessagePlacement,
  slashMenuLabel,
  slashNavigationDirection,
} from '../bridge/slashCommands';
import { slashArgumentHint } from '../bridge/slashArgumentHint';
import {
  filterModelGroups,
  indexModelDetails,
  filterVisibleModelReferences,
  conversationModelGroups,
  modelBillingGroups,
  modelDisplayLabel,
  modelReference,
  resolveModelSelection,
  accountModelAvailability,
  chatGptRecoveryModel,
} from '../bridge/modelCatalog';
import { formatSessionMetadata, sidebarSessionTimestamp } from '../bridge/sessionPresentation';
import { groupSessionsByProject } from '../bridge/conversationCatalog';
import { ALL_DESKTOP_COMMANDS } from '../bridge/desktopCommands';
import {
  isSessionRemote,
  refreshRemoteControl,
  remoteAvailability,
  remoteControlApi,
  remoteIndicator,
  remoteMenuLabel,
  toggleRemoteForSession,
  useRemoteControl,
} from '../bridge/remoteControl';
import {
  desktopCommandIsShadowed,
  resolveDesktopCommand,
  type DesktopCommandContext,
} from '../bridge/slashDispatch';
import {
  DEFAULT_VOICE_FLOW_STATE,
  VoiceFlowController,
  type VoiceFlowState,
} from '../audio/flow/controller';
import { sanitizeSpeakableText } from '../audio/flow/segmenter';
import { shouldAutoplayTrackedReply } from '../audio/autoplay';
import { ArchiveChatDialog } from './ArchiveChatDialog';
import { RenameSessionDialog } from './RenameSessionDialog';
import type { ScheduledCronJob } from '../bridge/scheduledTaskDraft';
import { Icon } from './Icon';
import { GitChangesButton } from './GitReview';
import { DesktopUpdateReminder } from './DesktopUpdateReminder';
import { commandPaletteColor } from './commandPaletteIcons';
import { CommandIcon } from './CommandIdentity';
import { parseSlashCommandPrefix } from './slashCommandMessage';
import { MentionMenu, commandMenuStyle } from './MentionMenu';
import { FileMentionPreview } from './FileMentionPreview';
import {
  contextMentionHref, contextMentionMarkdown, mentionCatalog, mentionMenuEntries,
  OPEN_CONTEXT_MENTION_EVENT, parseContextMentionHref,
  type ContextMention, type MentionMenuEntry,
} from '../bridge/composerMentions';
import { MarkdownContent } from './MarkdownContent';
import { browserAudio } from '../../../../../packages/teams/audio-interaction';
import { flowOwnerLabel, type VoiceOverlayAction, type VoiceOverlayView } from '../../shared/voiceOverlay';
import { voiceOverlayView } from './voice/voiceOverlayView';
import { providerById } from '../../shared/providers';
import { MAX_IMAGE_ATTACHMENTS } from '../../shared/imageInput';
import {
  audioConfigurationDefaults,
  resolveAudioLanguage,
} from '../../shared/generatedAudioConfiguration';
import type { NativeAudioOwner } from '../../shared/nativeAudio';
import {
  modelPickerSubmenuPlacement,
  MODEL_PICKER_MENU_WIDTH,
  MODEL_PICKER_SUBMENU_GAP,
  type ModelPickerSubmenuBounds,
  type ModelPickerSubmenuPlacement,
} from '../../../../../packages/chat-ui/modelPickerPlacement';
import { permissionModeOptions } from '../model/permissionModes';
import type { NarrationRunItem, RunItem, VisualizationContextChip } from '../model/runItem';
import { VisualizationContextBadge } from './VisualizationCard';
import type { SidebarMode, SidebarPreferences } from '../../shared/settings';

export const SIDEBAR_DEFAULT_WIDTH = 248;
export const SIDEBAR_MIN_WIDTH = 200;
export const SIDEBAR_MAX_WIDTH = 480;
const SIDEBAR_KEYBOARD_STEP = 16;
const PROJECT_ACTIONS_HIDE_DELAY = 700;
const SESSION_ACTIONS_LONG_PRESS_DELAY = 500;
const SESSION_POINTER_SENSOR = PointerSensor.configure({
  activationConstraints: [new PointerActivationConstraints.Distance({ value: 8 })],
});

type SidebarOrganization = 'project' | 'list';
type ChatSort = 'priority' | 'updated' | 'manual';

function sidebarSessionSortId(kind: 'sortable' | 'pinned' | 'static', projectPath: string, sessionId: string): string {
  return `sidebar-session:${kind}:${encodeURIComponent(projectPath)}:${encodeURIComponent(sessionId)}`;
}

/** Renderer-created or first-message rows have not received a durable path yet. */
function compareNewSidebarSessions(left: SessionRowDto, right: SessionRowDto): number {
  const leftIsNew = left.path === '';
  const rightIsNew = right.path === '';
  if (leftIsNew === rightIsNew) return 0;
  return leftIsNew ? -1 : 1;
}

export function clampSidebarWidth(width: number): number {
  return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, width));
}

function basename(path?: string): string {
  if (!path) return tr('desktop_chat_no_project');
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

function invoke(action: () => Promise<unknown>): void {
  void action().catch(() => undefined);
}

export function composerGoalActive(items: readonly RunItem[]): boolean {
  return composerGoalState(items).active;
}

function Button({ children, onClick, disabled = false, primary = false, success = false, danger = false, title }: {
  children: ReactNode;
  onClick(): void;
  disabled?: boolean;
  primary?: boolean;
  success?: boolean;
  danger?: boolean;
  title?: string;
}) {
  const t = useT();
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      onClick={onClick}
      style={{
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 7,
        minHeight: 32, padding: '6px 11px', borderRadius: 8,
        border: `0.5px solid ${primary ? t.accentBorder : success ? t.ok : t.border}`,
        background: primary ? t.accent : success ? t.ok : 'transparent',
        color: danger ? t.danger : primary || success ? '#fff' : t.text2,
        fontSize: 12.5, fontWeight: 600, cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled && !success ? 0.45 : 1,
      }}
    >
      {children}
    </button>
  );
}

function SidebarSessionProgress({ label }: { label: string }) {
  const t = useT();
  return <span className="sidebar-session-progress" role="progressbar" aria-label={label}
    style={{ color: t.text3 }}><span /></span>;
}

function projectInboxKey(session?: Pick<SessionRowDto, 'uuid' | 'activity_json'>) {
  const activity = assistantInboxActivity(session?.activity_json);
  return activity && session ? `assistant:${activity.sourceId}:${session.uuid}` : undefined;
}

export function SessionRow({ projectPath, session, active, pinned, opening, status, metadata, pinnedSection = false, onClick, onPin, onArchive, onRename, onMenu, readStatus, reorderable = false, sortableIndex = 0, roving }: {
  projectPath: string;
  session: Pick<SessionRowDto, 'uuid' | 'title' | 'modified_rfc3339' | 'message_count'>;
  metadata?: string;
  pinnedSection?: boolean;
  active: boolean;
  pinned: boolean;
  opening: boolean;
  status?: ReturnType<UseBridge['sessionRuntimeStatus']>;
  onClick(): void;
  /** A row without these has no pin, archive or rename: what it stands for is not the owner's to change. */
  onPin?(): void;
  onArchive?(): void;
  onRename?(): void;
  /** The parent shows this row's menu itself: a right click or a long press asks it to, at the pointer. */
  onMenu?(at: { left: number; top: number }, opener: HTMLElement): void;
  readStatus?: { unread?: InboxItem; toggle(): void };
  reorderable?: boolean;
  sortableIndex?: number;
  /** The row is one of a list the arrow keys move through (the Bots sidebar's): `id` names it in the list, and only the row that is the `tabStop` is reached by Tab. */
  roving?: { id: string; tabStop: boolean };
}) {
  const t = useT();
  const remote = useRemoteControl();
  const remoteApi = remoteControlApi();
  const remoteOn = isSessionRemote(remote.sessions, session.uuid);
  const remoteAvail = remoteAvailability(remote.status);
  const [actionsPosition, setActionsPosition] = useState<{ left: number; top: number } | null>(null);
  const hasActions = Boolean(onPin || onArchive || onRename || readStatus);
  const actionsMenuRef = useRef<HTMLDivElement>(null);
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointerGesture = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const suppressClick = useRef(false);
  const title = session.title || tr('remote_untitled');
  const sessionMetadata = metadata ?? formatSessionMetadata(session.modified_rfc3339, session.message_count);
  const sortable = useSortable({
    id: sidebarSessionSortId(reorderable ? 'sortable' : pinnedSection ? 'pinned' : 'static', projectPath, session.uuid),
    index: sortableIndex,
    group: reorderable ? projectPath : undefined,
    disabled: !reorderable || actionsPosition !== null,
    data: {
      projectPath,
      sessionId: session.uuid,
      sessionTitle: title,
      sessionMetadata,
      pinnedSection,
    },
  });
  const needsInput = sessionNeedsInput(status);
  const highlighted = active || opening;
  const attention = opening
    ? { kind: 'opening', label: tr('desktop_chat_opening_session'), color: t.accent }
    : status?.connection.status === 'error' || status?.error
    ? { kind: 'error', label: tr('desktop_chat_session_error'), color: t.danger }
    : needsInput
      ? { kind: 'input', label: tr('desktop_chat_waiting_input'), color: t.warn }
      : (status?.turnActive || status?.backgroundAgentsRunning)
        ? { kind: 'running', label: tr('chat_agent_group_running'), color: t.ok }
        : undefined;
  const clearLongPress = useCallback(() => {
    if (longPressTimer.current) clearTimeout(longPressTimer.current);
    longPressTimer.current = null;
  }, []);
  const closeActions = useCallback(() => setActionsPosition(null), []);
  useEffect(() => () => clearLongPress(), [clearLongPress]);
  useEffect(() => {
    if (!actionsPosition) return;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (!actionsMenuRef.current?.contains(event.target as Node)) closeActions();
    };
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); closeActions(); }
    };
    document.addEventListener('pointerdown', closeOnOutsidePointer, true);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer, true);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [actionsPosition, closeActions]);
  const openActions = useCallback((left: number, top: number, opener: HTMLElement) => {
    // A row with no menu of its own, or of its parent's, is not made unclickable by a long press.
    if (!onMenu && !hasActions) return;
    suppressClick.current = true;
    if (onMenu) onMenu({ left, top }, opener);
    else setActionsPosition({ left, top });
  }, [hasActions, onMenu]);
  return (
    <div
      ref={sortable.ref}
      className="sidebar-tree-row sidebar-session-row"
      data-session-reorderable={reorderable || undefined}
      data-dragging={sortable.isDragging || undefined}
      data-drag-target={sortable.isDropTarget || undefined}
      style={{ position: 'relative' }}
    >
      <button
        type="button"
        ref={reorderable ? sortable.handleRef : undefined}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          clearLongPress();
          suppressClick.current = false;
          const { clientX, clientY, currentTarget: opener } = event;
          event.currentTarget.setPointerCapture(event.pointerId);
          pointerGesture.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
          longPressTimer.current = setTimeout(() => {
            pointerGesture.current = null;
            openActions(clientX, clientY, opener);
          }, SESSION_ACTIONS_LONG_PRESS_DELAY);
        }}
        onPointerMove={(event) => {
          const gesture = pointerGesture.current;
          if (!gesture || gesture.pointerId !== event.pointerId) return;
          if (Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) > 8) {
            clearLongPress();
            if (reorderable && actionsPosition === null) suppressClick.current = true;
          }
        }}
        onPointerUp={(event) => {
          const gesture = pointerGesture.current;
          clearLongPress();
          if (gesture?.pointerId === event.pointerId) {
            pointerGesture.current = null;
          }
          if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
        }}
        onPointerCancel={(event) => {
          const gesture = pointerGesture.current;
          clearLongPress();
          if (gesture?.pointerId === event.pointerId) pointerGesture.current = null;
        }}
        onLostPointerCapture={() => {
          clearLongPress();
          pointerGesture.current = null;
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          clearLongPress();
          openActions(event.clientX, event.clientY, event.currentTarget);
        }}
        onKeyDown={event => {
          if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
          event.preventDefault();
          const point = event.currentTarget.getBoundingClientRect();
          openActions(point.left, point.bottom, event.currentTarget);
        }}
        onClick={(event) => {
          if (suppressClick.current) { event.preventDefault(); suppressClick.current = false; return; }
          onClick();
        }}
        disabled={opening}
        aria-busy={opening || undefined}
        data-session-id={session.uuid}
        data-row={roving?.id}
        tabIndex={roving ? (roving.tabStop ? 0 : -1) : undefined}
        aria-current={active ? 'page' : undefined}
        title={pinnedSection ? `${title}\n${projectPath}` : title}
        aria-label={`${title}, ${sessionMetadata}${needsInput ? `, ${tr('desktop_chat_needs_input')}` : ''}`}
        data-session-project-path={projectPath}
        style={{
          width: '100%', minHeight: 34, display: 'flex', alignItems: 'center', gap: pinnedSection ? 5 : 10,
          padding: pinnedSection ? '5px 64px 5px 10px' : '5px 64px 5px 30px', borderRadius: 10, border: 0, textAlign: 'left',
          touchAction: 'none', userSelect: 'none',
          background: active ? t.surfaceActive : opening ? t.surface : 'transparent', color: highlighted ? t.text : t.text2,
          cursor: opening ? 'wait' : 'pointer',
          fontSize: 13, fontWeight: active ? 600 : 400,
        }}
      >
        {pinnedSection && <Icon name="chat" size={15} stroke={1.7} />}
        <span style={{ display: 'flex', alignItems: 'center', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{title}</span>
          {needsInput && <NeedsInputBadge />}
          {opening
            ? <SidebarSessionProgress label={tr('desktop_chat_opening_session')} />
            // A session ERROR shows as a ringed mark at this row's trailing edge
            // instead (below), so it is not repeated inline here.
            : attention?.kind === 'running' ? <SidebarSessionProgress label={tr('desktop_apps_running')} />
            : !needsInput && attention && (pinnedSection || attention.kind !== 'error') ? <span aria-label={attention.label} title={attention.label} style={{ flexShrink: 0, width: 6, height: 6, marginLeft: 7, borderRadius: 99, background: attention.color }} /> : null}
        </span>
        <span className="sidebar-session-metadata" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: active ? t.text3OnActive : t.text4, fontSize: 11 }}>
          {sessionMetadata}
        </span>
      </button>
      {onPin && <button type="button" className="sidebar-row-action" aria-label={tr(pinned ? 'desktop_chat_unpin_named' : 'desktop_chat_pin_named', session.title || tr('remote_untitled'))}
        title={pinned ? tr('desktop_chat_unpin_session') : tr('desktop_chat_pin_session')} onClick={onPin} disabled={opening}
        style={{ position: 'absolute', right: 32, top: '50%', transform: 'translateY(-50%)', width: 26, height: 26, padding: 0, display: 'grid', placeItems: 'center', border: 0, borderRadius: 6, background: 'transparent', color: pinned ? t.accent : t.text3, cursor: 'pointer' }}>
        <Icon name="pin" size={16} />
      </button>}
      {onArchive && <button type="button" className="sidebar-row-action" aria-label={tr('desktop_chat_archive_named', session.title || tr('remote_untitled'))}
        title={tr('desktop_chat_archive_chat')} onClick={onArchive} disabled={opening}
        style={{ position: 'absolute', right: 4, top: '50%', transform: 'translateY(-50%)', width: 26, height: 26, padding: 0, display: 'grid', placeItems: 'center', border: 0, borderRadius: 6, background: 'transparent', color: t.text3, cursor: 'pointer' }}>
        <Icon name="archive" size={16} />
      </button>}
      {!pinnedSection && attention?.kind === 'error' && (
        // Sits where the pin/archive actions sit, and yields to them: the row
        // reveals those on hover/focus, and two marks in one slot would collide.
        <span
          className="sidebar-session-error"
          role="img"
          aria-label={attention.label}
          title={attention.label}
          style={{ position: 'absolute', right: 8, top: 4, width: 26, height: 26, display: 'grid', placeItems: 'center', color: attention.color, pointerEvents: 'none' }}
        >
          <Icon name="circleAlert" size={15} />
        </span>
      )}
      {actionsPosition && createPortal(
        <div ref={actionsMenuRef} className="session-actions-menu" role="menu" aria-label={tr('desktop_chat_session_actions', session.title || tr('remote_untitled'))}
          style={{ left: Math.max(12, Math.min(actionsPosition.left, window.innerWidth - 220)), top: Math.max(12, Math.min(actionsPosition.top, window.innerHeight - 190)) }}>
          {onRename && <button type="button" role="menuitem" disabled={opening} onClick={() => { closeActions(); onRename(); }}><Icon name="pencil" size={16} /> {tr('desktop_chat_rename')}</button>}
          {readStatus && <button type="button" role="menuitem" disabled={opening} onClick={() => { closeActions(); readStatus.toggle(); }}><Icon name="chat" size={16} /> {tr(readStatus.unread ? 'inbox_mark_read' : 'inbox_mark_unread')}</button>}
          {onPin && <button type="button" role="menuitem" onClick={() => { closeActions(); onPin(); }}><Icon name="pin" size={16} /> {pinned ? tr('drawer_session_unpin') : tr('drawer_session_pin')}</button>}
          {onArchive && <button type="button" role="menuitem" disabled={opening} onClick={() => { closeActions(); onArchive(); }}><Icon name="archive" size={16} /> {tr('settings_parity_archive')}</button>}
          {remoteApi && (
            <button type="button" role="menuitem" data-remote-control-toggle={remoteOn ? 'on' : 'off'}
              disabled={opening || (!remoteOn && !remoteAvail.available)}
              onClick={() => {
                closeActions();
                void remoteApi.setSession(session.uuid, !remoteOn).catch(() => undefined).finally(() => void refreshRemoteControl());
              }}>
              <Icon name="share" size={16} /> {remoteMenuLabel(remoteOn, remoteAvail)}
            </button>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}

export function BetaSidebar({ bridge, onOpenSettings, scheduled = false, onOpenScheduled, apps = false, onOpenApps, datasets = false, onOpenDatasets, changes = false, botsAvailable = false, teamsUnread = 0, friendsUnread = 0, sidebarMode = 'home', localAppProjects = [], onSelectSidebarMode, modePanel, homePanel, homeView = 'chats', onHomeViewChange, inboxBadge = 0, projectReads, notifications, sidebarCollapsed: collapsedByParent, onSidebarCollapsedChange, onOpenChat, children, topbar, pageSidebarRef }: {
  bridge: UseBridge;
  onOpenSettings(pageId?: string, providerId?: string): void;
  scheduled?: boolean;
  onOpenScheduled?(): void;
  apps?: boolean;
  onOpenApps?(): void;
  datasets?: boolean;
  onOpenDatasets?(): void;
  changes?: boolean;
  /** Bots can be used on this computer. Where they cannot, the sidebar does not mention them. */
  botsAvailable?: boolean;
  /** Messages not yet read in the Teams the signed-in account is in, all of them; the rail's Teams button shows the number. */
  teamsUnread?: number;
  /** Incoming friend requests and unread friend messages (D14); the rail's Friends button shows the number. */
  friendsUnread?: number;
  /** The selected workspace; Scheduled tasks and Review changes retain its sidebar. */
  sidebarMode?: SidebarMode;
  localAppProjects?: readonly string[];
  onSelectSidebarMode?(mode: SidebarMode): void;
  /** The sidebar's content in the modes other than Home, given what the search box holds (trimmed, in lower case). */
  modePanel?(mode: Exclude<SidebarMode, 'home'>, search: string): ReactNode;
  homePanel?: ReactNode;
  homeView?: 'chats' | 'projects';
  onHomeViewChange?(view: 'chats' | 'projects'): void;
  inboxBadge?: number;
  projectReads?: ReturnType<typeof useProjectAssistantReads>;
  notifications?: { active: boolean; label: string; count: number; open(): void };
  /** Whether the sidebar is hidden, when the parent keeps that (the View menu toggles it); absent, the sidebar keeps it itself. */
  sidebarCollapsed?: boolean;
  onSidebarCollapsedChange?(collapsed: boolean): void;
  onOpenChat?(): void;
  children?: ReactNode;
  topbar?: ReactNode;
  pageSidebarRef?(element: HTMLDivElement | null): void;
}) {
  const t = useT();
  const homeViewId = useId();
  const splitHome = Boolean(homePanel && onHomeViewChange);
  const projectListVisible = sidebarMode === 'home' && (!homePanel || (splitHome && homeView === 'projects')) && !scheduled;
  const [projectsVisited, setProjectsVisited] = useState(false);
  useEffect(() => { if (projectListVisible) setProjectsVisited(true); }, [projectListVisible]);
  const notificationsActive = notifications?.active === true;
  // Every sidebar mode (Home, Bots, Teams, Apps) narrows its list with the sidebar's search box (`modePanel(mode, search)`); a page that replaces the sidebar has none, and Friends has a filter field of its own.
  const searchable = !notificationsActive && !apps && !datasets && !scheduled && !changes && sidebarMode !== 'friends' && !(sidebarMode === 'home' && homePanel && !projectListVisible);
  const asideRef = useRef<HTMLElement>(null);
  const railRef = useRef<HTMLElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const resizingPointerRef = useRef<number | null>(null);
  const settings = bridge.bootstrap?.settings;
  const spaces = bridge.bootstrap?.conversationSpaces;
  const currentSpace = spaces?.activeMode ?? 'chat';
  const scheduledWorkspace = bridge.bootstrap?.scheduledWorkspace;
  const globalWorkspace = spaces?.globalWorkspaces[currentSpace];
  const projects = useMemo(
    () => (settings?.projects ?? []).filter((path) => path !== scheduledWorkspace && !localAppProjects.includes(path) && spaces?.projects[path]?.includes(currentSpace)),
    [scheduledWorkspace, settings?.projects, spaces?.projects, currentSpace, localAppProjects],
  );
  const generalPaths = useMemo(() => [...new Set([globalWorkspace, scheduledWorkspace].filter((path): path is string => Boolean(path)))], [globalWorkspace, scheduledWorkspace]);
  const projectIds = useMemo(() => new Set(projects), [projects]);
  const ownedPaths = useMemo(() => [...new Set((spaces?.sessions ?? []).filter((owner) => owner.mode === currentSpace
    && (owner.projectId === null || projectIds.has(owner.projectId))).map((owner) => owner.projectPath))], [spaces?.sessions, currentSpace, projectIds]);
  const allPinnedSessions = settings?.pinnedSessions ?? [];
  const pinnedSessions = allPinnedSessions.filter((pin) => {
    const owner = spaces?.sessions.find((entry) => entry.projectPath === pin.projectPath && entry.sessionId === pin.sessionId);
    const row = bridge.bootstrap?.projectCatalogs?.[pin.projectPath]?.sessions.find((entry) => entry.uuid === pin.sessionId);
    return (owner?.mode ?? row?.mode) === currentSpace
      && (!owner || owner.projectId === null || projectIds.has(owner.projectId));
  });
  const archivedSessions = (settings?.archivedSessions ?? []).filter((session) => session.mode === currentSpace
    && (session.projectId == null || projectIds.has(session.projectId)));
  // A Bot's folder is not a project: new chats started from the sidebar go to the selected project instead.
  const selectedProject = bridge.activeBotId !== undefined
    ? spaces?.navigation[currentSpace].projectId ?? undefined
    : bridge.activeSession?.projectId !== undefined
      ? bridge.activeSession.projectId ?? undefined
      : spaces?.navigation[currentSpace].projectId ?? undefined;
  const visibleSession = bridge.activeSession ?? bridge.bootstrap?.activeSession ?? settings?.activeSession;
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(
    () => new Set(selectedProject ? [selectedProject] : []),
  );
  const [showAllSessions, setShowAllSessions] = useState<Record<string, boolean>>({});
  const [pinnedExpanded, setPinnedExpanded] = useState(true);
  const [ownCollapsed, setOwnCollapsed] = useState(false);
  const sidebarCollapsed = notificationsActive || (collapsedByParent ?? ownCollapsed);
  const setSidebarCollapsed = useCallback((collapsed: boolean) => {
    setOwnCollapsed(collapsed);
    onSidebarCollapsedChange?.(collapsed);
  }, [onSidebarCollapsedChange]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const searchInputRef = useRef<HTMLInputElement>(null);
  const normalizedSearch = searchQuery.trim().toLocaleLowerCase();
  const matchesSearch = (value: string) => !normalizedSearch || value.toLocaleLowerCase().includes(normalizedSearch);
  useLayoutEffect(() => {
    const blocked = Boolean(bridge.projectCreationOpen || bridge.resumeApprovalPending);
    asideRef.current?.toggleAttribute('inert', sidebarCollapsed || blocked);
    railRef.current?.toggleAttribute('inert', blocked);
  }, [bridge.projectCreationOpen, bridge.resumeApprovalPending, sidebarCollapsed]);
  const blockNavigation = useCallback((event: { preventDefault(): void; stopPropagation(): void }) => {
    if (!bridge.projectCreationOpen && !bridge.resumeApprovalPending) return;
    event.preventDefault();
    event.stopPropagation();
  }, [bridge.projectCreationOpen, bridge.resumeApprovalPending]);
  // Without a parent to keep the workspace mode, Home returns to the chat.
  const selectMode = (mode: SidebarMode) => {
    if (onSelectSidebarMode) onSelectSidebarMode(mode);
    else if (mode === 'home') onOpenChat?.();
  };
  // What the rail marks as the page the window is on: data-active draws it (global.css), aria-current tells assistive technology.
  const railMarked = !scheduled && !changes && !notificationsActive;
  const modeMarked = (mode: SidebarMode) => railMarked && sidebarMode === mode;
  const messagesLabel = tr('inbox_title');
  const chatsMarked = modeMarked('home') && homeView === 'chats';
  const projectsMarked = modeMarked('home') && homeView === 'projects';
  const selectHomeView = (view: 'chats' | 'projects') => {
    if (onHomeViewChange) onHomeViewChange(view);
    else selectMode('home');
  };
  const appsMarked = railMarked && !datasets && (sidebarMode === 'apps' || (!onSelectSidebarMode && apps));
  // The rail's Teams button says how many messages wait: the number is for the eye, the label for everything else.
  const teamsBadge = unreadBadgeText(teamsUnread);
  const teamsRailLabel = teamsBadge ? tr('desktop_teams_rail_unread', Math.floor(teamsUnread)) : tr('teams_title');
  const friendsBadge = unreadBadgeText(friendsUnread);
  const friendsRailLabel = friendsBadge ? tr('desktop_friends_rail_unread', Math.floor(friendsUnread)) : tr('friends_title');
  const activeCatalogRows = visibleSession ? bridge.bootstrap?.projectCatalogs?.[visibleSession.projectPath]?.sessions : undefined;
  const activeRowIndex = activeCatalogRows?.findIndex((row) => row.uuid === visibleSession?.sessionId) ?? -1;
  // Reveal a draft again on its first prompt, even if the catalog already
  // had an empty row. A persistence refresh must not take focus again.
  const hasMessages = (activeCatalogRows?.[activeRowIndex]?.message_count ?? 0) > 0;
  const revealedSessionKey = !scheduled && visibleSession && activeRowIndex >= 0
    ? `${visibleSession.projectPath}\0${visibleSession.sessionId}\0${hasMessages}` : null;
  const focusedSessionRef = useRef<string | null>(null);
  useEffect(() => {
    if (!revealedSessionKey || !visibleSession) return;
    const projectPath = visibleSession.projectPath;
    setExpandedProjects((current) => current.has(projectPath) ? current : new Set([...current, projectPath]));
    if (activeRowIndex >= 5) setShowAllSessions((current) => current[projectPath] ? current : { ...current, [projectPath]: true });
  }, [revealedSessionKey, activeRowIndex, visibleSession?.projectPath]);
  useEffect(() => {
    if (!revealedSessionKey) { focusedSessionRef.current = null; return; }
    if (!projectListVisible) { focusedSessionRef.current = revealedSessionKey; return; }
    if (focusedSessionRef.current === revealedSessionKey) return;
    const row = asideRef.current?.querySelector<HTMLButtonElement>('[data-session-id][aria-current="page"]');
    if (!row) return;
    focusedSessionRef.current = revealedSessionKey;
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: 'nearest' });
  }, [revealedSessionKey, expandedProjects, showAllSessions, projectListVisible]);
  const [menuProject, setMenuProject] = useState<string | null>(null);
  const [projectsMenu, setProjectsMenu] = useState<'root' | 'organize' | 'sort' | null>(null);
  useEffect(() => {
    if (!projectListVisible) { setMenuProject(null); setProjectsMenu(null); }
  }, [projectListVisible]);
  const [projectsMenuPosition, setProjectsMenuPosition] = useState<{ left: number; top: number } | null>(null);
  const [sidebarOrganization, setSidebarOrganization] = useState<SidebarOrganization>(() => settings?.sidebar?.organization ?? 'project');
  const [chatSort, setChatSort] = useState<ChatSort>(() => settings?.sidebar?.chatSort ?? 'updated');
  const [projectActionsVisible, setProjectActionsVisible] = useState(false);
  const projectsMenuRef = useRef<HTMLDivElement>(null);
  const projectsMenuTriggerRef = useRef<HTMLButtonElement>(null);
  const projectActionsHideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [openingSessionKey, setOpeningSessionKey] = useState<string | null>(null);
  const [editingProject, setEditingProject] = useState<string | null>(null);
  const [archiveTarget, setArchiveTarget] = useState<{projectPath: string; sessionId: string; title: string; inputSelection?: SessionOpenSelection; selection?: SessionMetadataSelection} | null>(null);
  const [archiveJobs, setArchiveJobs] = useState<ScheduledCronJob[]>([]);
  const [archiveLoading, setArchiveLoading] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [archiveError, setArchiveError] = useState('');
  const [renameTarget, setRenameTarget] = useState<{ projectPath: string; sessionId: string; title: string; inputSelection?: SessionOpenSelection; selection?: SessionMetadataSelection } | null>(null);
  const [renamingSession, setRenamingSession] = useState(false);
  const [renameLoading, setRenameLoading] = useState(false);
  const [renameError, setRenameError] = useState('');
  const archiveRequest = useRef(0);
  const renameRequest = useRef(0);
  const archiveSelection = useRef<SessionMetadataSelection | null>(null);
  const renameSelection = useRef<SessionMetadataSelection | null>(null);
  const releaseMetadata = useRef(bridge.releaseSessionMetadata);
  releaseMetadata.current = bridge.releaseSessionMetadata;
  const releaseSelection = (selection: SessionMetadataSelection | null) => {
    if (selection) void releaseMetadata.current(selection).catch(() => {});
  };
  useEffect(() => () => {
    archiveRequest.current++; renameRequest.current++;
    releaseSelection(archiveSelection.current); releaseSelection(renameSelection.current);
    archiveSelection.current = null; renameSelection.current = null;
  }, []);
  const closeArchive = () => {
    archiveRequest.current++;
    releaseSelection(archiveSelection.current); archiveSelection.current = null;
    setArchiveTarget(null);
  };
  const prepareArchive = async (projectPath: string, sessionId: string, title: string, selection?: SessionOpenSelection) => {
    const version = ++archiveRequest.current;
    releaseSelection(archiveSelection.current); archiveSelection.current = null;
    setArchiveTarget({ projectPath, sessionId, title, inputSelection: selection });
    setArchiveJobs([]); setArchiveError(''); setArchiveLoading(true);
    try {
      const captured = await bridge.prepareSessionMetadata(projectPath, sessionId, selection);
      if (version !== archiveRequest.current) { releaseSelection(captured); return; }
      archiveSelection.current = captured;
      setArchiveTarget({ projectPath, sessionId, title, inputSelection: selection, selection: captured });
      const jobs = await bridge.preflightSessionArchive(projectPath, sessionId, captured);
      if (version === archiveRequest.current) setArchiveJobs(jobs);
    }
    catch (cause) { if (version === archiveRequest.current) setArchiveError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (version === archiveRequest.current) setArchiveLoading(false); }
  };
  const retryArchive = async () => {
    if (!archiveTarget) return;
    const selection = archiveSelection.current;
    if (!selection) return prepareArchive(archiveTarget.projectPath, archiveTarget.sessionId, archiveTarget.title, archiveTarget.inputSelection);
    const version = ++archiveRequest.current;
    setArchiveError(''); setArchiveLoading(true);
    try {
      const jobs = await bridge.preflightSessionArchive(archiveTarget.projectPath, archiveTarget.sessionId, selection);
      if (version === archiveRequest.current) setArchiveJobs(jobs);
    } catch (cause) { if (version === archiveRequest.current) setArchiveError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (version === archiveRequest.current) setArchiveLoading(false); }
  };
  const confirmArchive = async () => {
    if (!archiveTarget?.selection || archiving) return;
    setArchiving(true); setArchiveError('');
    try { await bridge.archiveSession(archiveTarget.projectPath, archiveTarget.sessionId, archiveTarget.selection); closeArchive(); }
    catch (cause) { setArchiveError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setArchiving(false); }
  };
  const closeRename = () => {
    renameRequest.current++;
    releaseSelection(renameSelection.current); renameSelection.current = null;
    setRenameTarget(null);
  };
  const prepareRename = async (projectPath: string, sessionId: string, title: string, selection?: SessionOpenSelection) => {
    const version = ++renameRequest.current;
    releaseSelection(renameSelection.current); renameSelection.current = null;
    setRenameTarget({ projectPath, sessionId, title, inputSelection: selection });
    setRenameError(''); setRenameLoading(true);
    try {
      const captured = await bridge.prepareSessionMetadata(projectPath, sessionId, selection);
      if (version !== renameRequest.current) { releaseSelection(captured); return; }
      renameSelection.current = captured;
      setRenameTarget({ projectPath, sessionId, title, inputSelection: selection, selection: captured });
    } catch (cause) { if (version === renameRequest.current) setRenameError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (version === renameRequest.current) setRenameLoading(false); }
  };
  const confirmRename = async (title: string) => {
    if (!renameTarget || renamingSession) return;
    if (!renameTarget.selection) {
      await prepareRename(renameTarget.projectPath, renameTarget.sessionId, renameTarget.title, renameTarget.inputSelection);
      return;
    }
    setRenamingSession(true); setRenameError('');
    try {
      await bridge.renameSession(renameTarget.projectPath, renameTarget.sessionId, title, renameTarget.selection);
      closeRename();
    } catch (cause) {
      setRenameError(cause instanceof Error ? cause.message : String(cause));
    } finally { setRenamingSession(false); }
  };
  const [sidebarWidth, setSidebarWidth] = useState(SIDEBAR_DEFAULT_WIDTH);
  const [resizingSidebar, setResizingSidebar] = useState(false);

  const revealProjectActions = useCallback(() => {
    if (projectActionsHideTimer.current) clearTimeout(projectActionsHideTimer.current);
    setProjectActionsVisible(true);
  }, []);
  const scheduleProjectActionsHide = useCallback(() => {
    if (projectActionsHideTimer.current) clearTimeout(projectActionsHideTimer.current);
    projectActionsHideTimer.current = setTimeout(() => {
      setProjectActionsVisible(false);
      projectActionsHideTimer.current = null;
    }, PROJECT_ACTIONS_HIDE_DELAY);
  }, []);
  const openProjectsMenu = useCallback((trigger: HTMLButtonElement) => {
    const rect = trigger.getBoundingClientRect();
    revealProjectActions();
    setProjectsMenuPosition({ left: rect.left, top: rect.bottom + 6 });
    setProjectsMenu((current) => current === 'root' ? null : 'root');
  }, [revealProjectActions]);
  const closeProjectsMenu = useCallback((restoreFocus = false) => {
    setProjectsMenu(null);
    if (restoreFocus) projectsMenuTriggerRef.current?.focus();
  }, []);

  useEffect(() => () => {
    if (projectActionsHideTimer.current) clearTimeout(projectActionsHideTimer.current);
  }, []);
  useEffect(() => {
    if (!settings?.sidebar) return;
    setSidebarOrganization(settings.sidebar.organization);
    setChatSort(settings.sidebar.chatSort);
  }, [settings?.sidebar]);
  useEffect(() => {
    if (!projectsMenu) return;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (projectsMenuRef.current?.contains(target) || projectsMenuTriggerRef.current?.contains(target)) return;
      closeProjectsMenu();
    };
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      closeProjectsMenu(true);
    };
    document.addEventListener('pointerdown', closeOnOutsidePointer, true);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer, true);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [closeProjectsMenu, projectsMenu]);

  useEffect(() => {
    if (!resizingSidebar) return;
    const previousCursor = document.body.style.cursor;
    const previousUserSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    return () => {
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousUserSelect;
    };
  }, [resizingSidebar]);

  useEffect(() => {
    setMenuProject(null);
    if (selectedProject) {
      setExpandedProjects((current) => current.has(selectedProject) ? current : new Set([...current, selectedProject]));
    }
  }, [selectedProject]);

  const loadMissingCatalogs = useMemo(() => sidebarCatalogLoader(bridge.listProjectSessions), [bridge.listProjectSessions]);
  useEffect(() => {
    const visible = sidebarOrganization === 'list' || normalizedSearch ? projects : expandedProjects;
    loadMissingCatalogs(bridge.bootstrap?.revision, bridge.bootstrap?.projectCatalogs, [
      ...visible, ...generalPaths, ...ownedPaths, ...allPinnedSessions.map(session => session.projectPath),
    ]);
  }, [bridge.bootstrap?.revision, bridge.bootstrap?.projectCatalogs, loadMissingCatalogs, expandedProjects,
    normalizedSearch, projects, sidebarOrganization, generalPaths, ownedPaths, allPinnedSessions]);

  const pinnedKeys = useMemo(
    () => new Set(pinnedSessions.map((session) => `${session.projectPath}\0${session.sessionId}`)),
    [pinnedSessions],
  );
  const openSidebarSession = useCallback((projectPath: string, sessionId: string) => {
    if (bridge.projectCreationOpen || bridge.resumeApprovalPending) return;
    onOpenChat?.();
    const key = `${projectPath}\0${sessionId}`;
    setOpeningSessionKey(key);
    const row = bridge.bootstrap?.projectCatalogs?.[projectPath]?.sessions.find((session) => session.uuid === sessionId);
    // First-message rows can precede the transcript. Let the host reopen the live session in that case.
    const opening = row?.path
      ? bridge.openSession(projectPath, sessionId, { scope: 'current', transcriptPath: row.path })
      : bridge.openSession(projectPath, sessionId);
    void opening
      .catch(() => undefined)
      .finally(() => setOpeningSessionKey((current) => current === key ? null : current));
  }, [bridge.bootstrap?.projectCatalogs, bridge.openSession, bridge.projectCreationOpen, bridge.resumeApprovalPending, onOpenChat]);
  const editProject = useCallback((projectPath: string) => {
    if (bridge.projectCreationOpen || bridge.resumeApprovalPending) return;
    onOpenChat?.();
    setExpandedProjects((current) => current.has(projectPath) ? current : new Set([...current, projectPath]));
    setEditingProject(projectPath);
    void bridge.newSession(projectPath)
      .catch(() => undefined)
      .finally(() => setEditingProject((current) => current === projectPath ? null : current));
  }, [bridge.newSession, bridge.projectCreationOpen, bridge.resumeApprovalPending, onOpenChat]);
  const pinInput = (projectPath: string, sessionId: string, title: string) => ({ projectPath, sessionId, title });
  const manualSessionOrder = useMemo(() => settings?.sidebar?.manualSessionOrder ?? {}, [settings?.sidebar?.manualSessionOrder]);
  const sortedSessions = useCallback((projectPath: string, sessions: readonly SessionRowDto[]) => {
    sessions = sessions.filter((session) => session.mode === currentSpace);
    if (chatSort === 'manual') {
      const order = new Map((manualSessionOrder[projectPath] ?? []).map((sessionId, index) => [sessionId, index]));
      return [...sessions].sort((left, right) => {
        const newSessionOrder = compareNewSidebarSessions(left, right);
        if (newSessionOrder !== 0) return newSessionOrder;
        const leftIndex = order.get(left.uuid);
        const rightIndex = order.get(right.uuid);
        // New sessions precede the saved drag order, newest first.
        if (leftIndex === undefined && rightIndex === undefined) {
          return sidebarSessionTimestamp(right) - sidebarSessionTimestamp(left);
        }
        return (leftIndex ?? -1) - (rightIndex ?? -1);
      });
    }
    return [...sessions].sort((left, right) => {
      const newSessionOrder = compareNewSidebarSessions(left, right);
      if (newSessionOrder !== 0) return newSessionOrder;
      if (chatSort === 'priority') {
        const leftActive = visibleSession?.projectPath === projectPath && visibleSession.sessionId === left.uuid;
        const rightActive = visibleSession?.projectPath === projectPath && visibleSession.sessionId === right.uuid;
        if (leftActive !== rightActive) return leftActive ? -1 : 1;
      }
      return sidebarSessionTimestamp(right) - sidebarSessionTimestamp(left);
    });
  }, [chatSort, currentSpace, manualSessionOrder, visibleSession]);
  const groupedSessions = useMemo(() => groupSessionsByProject(
    bridge.bootstrap?.projectCatalogs, spaces?.sessions ?? [], currentSpace,
  ), [bridge.bootstrap?.projectCatalogs, spaces?.sessions, currentSpace]);
  // The flat list, search and project sections all consume the same sorted rows.
  const projectRows = useMemo(() => {
    const result = new Map<string, { projectPath: string; projectId: string; session: SessionRowDto }[]>();
    for (const [projectId, rows] of groupedSessions) {
      if (projectId === null) continue;
      const paths = new Map(rows.map(row => [row.session.uuid, row.projectPath]));
      result.set(projectId, sortedSessions(projectId, rows.map(row => row.session))
        .map(session => ({ projectPath: paths.get(session.uuid)!, projectId, session })));
    }
    return result;
  }, [groupedSessions, sortedSessions]);
  const rowsForProject = useCallback((projectId: string) => projectRows.get(projectId) ?? [], [projectRows]);
  const globalSessions = useMemo(() => [...(groupedSessions.get(null) ?? [])]
    .sort((left, right) => sidebarSessionTimestamp(right.session) - sidebarSessionTimestamp(left.session)), [groupedSessions]);
  const allProjectSessions = useMemo(() => projects.flatMap((projectPath) => (
    rowsForProject(projectPath)
  )).sort((left, right) => {
    const newSessionOrder = compareNewSidebarSessions(left.session, right.session);
    if (newSessionOrder !== 0) return newSessionOrder;
    if (chatSort === 'manual') return 0;
    if (chatSort === 'priority') {
      const leftActive = visibleSession?.projectPath === left.projectPath && visibleSession.sessionId === left.session.uuid;
      const rightActive = visibleSession?.projectPath === right.projectPath && visibleSession.sessionId === right.session.uuid;
      if (leftActive !== rightActive) return leftActive ? -1 : 1;
    }
    return sidebarSessionTimestamp(right.session) - sidebarSessionTimestamp(left.session);
  }), [chatSort, projects, rowsForProject, visibleSession]);
  const unreadRow = (session?: SessionRowDto) => {
    const key = projectInboxKey(session);
    return key ? projectReads?.rows.get(key) : undefined;
  };
  const readStatusFor = (session?: SessionRowDto) => {
    if (!projectReads?.ready) return undefined;
    const key = projectInboxKey(session);
    if (!key) return undefined;
    const unread = projectReads.rows.get(key);
    return { unread, toggle: () => { void projectReads.toggle(key, unread); } };
  };
  const searchedProjectSessions = normalizedSearch
    ? allProjectSessions.filter(({ projectId, session }) => matchesSearch(basename(projectId)) || matchesSearch(session.title || tr('remote_untitled')))
    : allProjectSessions;
  const visibleProjects = normalizedSearch
    ? projects.filter((path) => matchesSearch(basename(path)) ||
      rowsForProject(path).some(({ session }) => matchesSearch(session.title || tr('remote_untitled'))))
    : projects;
  const projectSessionIndices = useMemo(() => {
    const nextIndexByProject = new Map<string, number>();
    const indexBySession = new Map<string, number>();
    for (const { projectPath, projectId, session } of allProjectSessions) {
      const key = `${projectPath}\0${session.uuid}`;
      const index = nextIndexByProject.get(projectId) ?? 0;
      indexBySession.set(key, index);
      nextIndexByProject.set(projectId, index + 1);
    }
    return indexBySession;
  }, [allProjectSessions]);
  const persistSidebarPreferences = useCallback((next: Partial<SidebarPreferences>) => {
    void bridge.updateSidebarPreferences({
      organization: next.organization ?? sidebarOrganization,
      chatSort: next.chatSort ?? chatSort,
      manualSessionOrder: next.manualSessionOrder ?? manualSessionOrder,
    });
  }, [bridge, chatSort, manualSessionOrder, sidebarOrganization]);
  const chooseSidebarOrganization = useCallback((organization: SidebarOrganization) => {
    setSidebarOrganization(organization);
    persistSidebarPreferences({ organization });
    closeProjectsMenu(true);
  }, [closeProjectsMenu, persistSidebarPreferences]);
  const chooseChatSort = useCallback((sort: ChatSort) => {
    setChatSort(sort);
    persistSidebarPreferences({ chatSort: sort });
    closeProjectsMenu(true);
  }, [closeProjectsMenu, persistSidebarPreferences]);
  const moveSessionToIndex = useCallback((projectPath: string, sessionId: string, targetIndex: number) => {
    const sessions = sortedSessions(projectPath, bridge.bootstrap?.projectCatalogs?.[projectPath]?.sessions ?? []);
    const order = sessions.map((session) => session.uuid).filter((id) => id !== sessionId);
    const sourceIndex = sessions.findIndex((session) => session.uuid === sessionId);
    if (sourceIndex < 0) return;
    const destinationIndex = Math.max(0, Math.min(targetIndex, order.length));
    if (sourceIndex === destinationIndex) return;
    order.splice(destinationIndex, 0, sessionId);
    setChatSort('manual');
    persistSidebarPreferences({ chatSort: 'manual', manualSessionOrder: { ...manualSessionOrder, [projectPath]: order } });
    void bridge.touchSession(projectPath, sessionId, { scope: 'current', transcriptPath: sessions[sourceIndex].path });
  }, [bridge, manualSessionOrder, persistSidebarPreferences, sortedSessions]);
  const handleSessionDragEnd = useCallback((event: DragEndEvent) => {
    const { source, target } = event.operation;
    if (event.canceled || !target || !isSortable(source)) return;
    const data = source.data as { projectPath?: unknown; sessionId?: unknown };
    if (typeof data.projectPath !== 'string' || typeof data.sessionId !== 'string') return;
    moveSessionToIndex(data.projectPath, data.sessionId, source.index);
  }, [moveSessionToIndex]);
  const startSidebarResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    resizingPointerRef.current = event.pointerId;
    setResizingSidebar(true);
  }, []);
  const resizeSidebar = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (resizingPointerRef.current !== event.pointerId) return;
    const sidebarLeft = asideRef.current?.getBoundingClientRect().left ?? 0;
    setSidebarWidth(clampSidebarWidth(event.clientX - sidebarLeft));
  }, []);
  const finishSidebarResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    resizingPointerRef.current = null;
    setResizingSidebar(false);
  }, []);
  const resizeSidebarWithKeyboard = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    setSidebarWidth((current) => {
      if (event.key === 'Home') return SIDEBAR_MIN_WIDTH;
      if (event.key === 'End') return SIDEBAR_MAX_WIDTH;
      const delta = event.key === 'ArrowLeft' ? -SIDEBAR_KEYBOARD_STEP : SIDEBAR_KEYBOARD_STEP;
      return clampSidebarWidth(current + delta);
    });
  }, []);

  return (
    <>
    <div className="desktop-navigation" data-notifications={notificationsActive || undefined} data-collapsed={sidebarCollapsed || undefined} data-workspace={children ? 'true' : undefined} style={{
      '--rail-material': t.sidebarBg, '--sidebar-material': t.sidebarPanelBg, '--desktop-surface': t.stageBg,
      '--desktop-sidebar-width': `${sidebarWidth}px`,
      '--sidebar-button-surface': t.surface, '--desktop-accent': t.accent,
      '--nav-accent': t.accent2, '--nav-on-accent': t.windowBg, '--nav-danger': t.danger,
      '--text': t.text, '--text3': t.text3OnActive, '--nav-panel-border': t.border,
    } as CSSProperties}>
      <div ref={toolbarRef} className="drag-region desktop-window-toolbar" aria-disabled={bridge.projectCreationOpen || bridge.resumeApprovalPending || undefined} onClickCapture={blockNavigation}>
        <div className="desktop-sidebar-brand">
          {!notificationsActive && <button type="button" className="desktop-rail-button desktop-rail-toggle" aria-label={sidebarCollapsed ? tr('desktop_show_sidebar') : tr('desktop_hide_sidebar')} aria-controls="desktop-session-sidebar" aria-expanded={!sidebarCollapsed} title={sidebarCollapsed ? tr('desktop_show_sidebar') : tr('desktop_hide_sidebar')} onClick={() => setSidebarCollapsed(!sidebarCollapsed)}><DesktopIcon name="sidebar" size={19} /></button>}
          <strong style={{ color: t.text, fontSize: 17, fontWeight: 650, letterSpacing: '-.035em', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>LingXi</strong>
          {searchable && <button type="button" className="sidebar-header-icon" aria-label={tr('desktop_search_chats')} title={tr('desktop_search_chats')} aria-expanded={searchOpen} onClick={() => { setSidebarCollapsed(false); setSearchOpen(true); window.requestAnimationFrame(() => searchInputRef.current?.focus()); }} style={{ color: t.text3 }}><DesktopIcon name="search" size={18} /></button>}
        </div>
        {topbar}
      </div>
      <div className="desktop-body">
      <nav ref={railRef} className="desktop-nav-rail no-drag" aria-label={tr('desktop_main_navigation')} aria-disabled={bridge.projectCreationOpen || bridge.resumeApprovalPending || undefined} onClickCapture={blockNavigation}>
        <button type="button" id={`${homeViewId}-chats`} className="desktop-rail-button desktop-rail-workspace desktop-rail-chats" aria-current={chatsMarked ? 'page' : undefined} aria-label={inboxBadge > 0 ? `${messagesLabel} (${inboxBadge})` : messagesLabel} title={messagesLabel} onClick={() => selectHomeView('chats')}><DesktopIcon name="chat" size={20} />{inboxBadge > 0 ? <span className="desktop-rail-count" aria-hidden="true">{unreadBadgeText(inboxBadge)}</span> : null}</button>
        {notifications ? <button type="button" className="desktop-rail-button desktop-rail-notifications" data-active={notifications.active || undefined}
          aria-current={notifications.active ? 'page' : undefined}
          aria-label={notifications.count ? `${notifications.label} (${notifications.count})` : notifications.label}
          title={notifications.label} onClick={notifications.open}>
          <DesktopIcon name="bell" size={20} />
          {notifications.count ? <span className="desktop-rail-count" aria-hidden="true">{unreadBadgeText(notifications.count)}</span> : null}
        </button> : null}
        <button type="button" id={`${homeViewId}-projects`} className="desktop-rail-button desktop-rail-workspace desktop-rail-projects" aria-current={projectsMarked ? 'page' : undefined}
          aria-label={tr('drawer_entry_projects')}
          title={tr('drawer_entry_projects')} onClick={() => selectHomeView('projects')}>
          <DesktopIcon name="folder" size={20} />
        </button>
        {botsAvailable && <button type="button" className="desktop-rail-button" data-active={modeMarked('bots') || undefined} aria-current={modeMarked('bots') ? 'page' : undefined} aria-label={tr('bots_title')} title={tr('bots_title')} onClick={() => selectMode('bots')}><Icon name="bot" size={21} stroke={1.7} /></button>}
        <button type="button" className="desktop-rail-button desktop-rail-teams" data-active={modeMarked('teams') || undefined} aria-current={modeMarked('teams') ? 'page' : undefined} aria-label={teamsRailLabel} title={teamsRailLabel} onClick={() => selectMode('teams')}>
          <Icon name="users" size={21} stroke={1.7} />
          {teamsBadge && <span className="desktop-rail-count" data-kind="unread" aria-hidden="true">{teamsBadge}</span>}
        </button>
        <button type="button" className="desktop-rail-button desktop-rail-friends" data-active={modeMarked('friends') || undefined} aria-current={modeMarked('friends') ? 'page' : undefined} aria-label={friendsRailLabel} title={friendsRailLabel} onClick={() => selectMode('friends')}>
          <Icon name="user" size={21} stroke={1.7} />
          {friendsBadge && <span className="desktop-rail-count" data-kind="unread" aria-hidden="true">{friendsBadge}</span>}
        </button>
        {desktopFeatures.localApps && <button type="button" className="desktop-rail-button" data-active={appsMarked || undefined} aria-current={appsMarked ? 'page' : undefined} aria-label={tr('apps_title')} title={tr('apps_title')} onClick={() => onSelectSidebarMode ? selectMode('apps') : onOpenApps?.()}><DesktopIcon name="apps" size={20}/></button>}
        {desktopFeatures.datasetManagement && onOpenDatasets && <button type="button" className="desktop-rail-button" data-active={datasets || undefined} aria-current={datasets ? 'page' : undefined} aria-label={tr('apps_datasets')} title={tr('apps_datasets')} onClick={onOpenDatasets}><DatasetGlyph /></button>}
        <span className="desktop-rail-divider" aria-hidden="true" />
        <button type="button" className="desktop-rail-button" data-active={scheduled || undefined} aria-current={scheduled ? 'page' : undefined} aria-label={tr('desktop_chat_scheduled_tasks')} title={tr('desktop_chat_scheduled_tasks')} onClick={onOpenScheduled}><DesktopIcon name="clock" size={20} /></button>
        <GitChangesButton active={changes} />
        {bridge.desktop?.currentModel && !bridge.sessionLoading && (
          <SidebarModelButton key={bridge.activeSession?.sessionId} bridge={bridge} onOpenSettings={onOpenSettings} />
        )}
        <SidebarAccountMenu onOpenSettings={onOpenSettings} />
        <DesktopUpdateReminder />
      </nav>
    <div className="desktop-surface">
    <aside
      id="desktop-session-sidebar"
      className="desktop-sidebar"
      ref={asideRef}
      aria-hidden={sidebarCollapsed || undefined}
      aria-disabled={bridge.projectCreationOpen || bridge.resumeApprovalPending || undefined}
      onClickCapture={blockNavigation}
      data-resizing={resizingSidebar || undefined}
      style={{ position: 'relative', width: sidebarWidth, flexShrink: 0, display: 'flex', flexDirection: 'column', '--desktop-accent': t.accent } as CSSProperties}
    >
      {scheduled || datasets ? <div ref={pageSidebarRef} className="desktop-page-sidebar" /> : <>
      {searchOpen && searchable && <div className="sidebar-search"><DesktopIcon name="search" size={15} /><input ref={searchInputRef} type="search" aria-label={tr('desktop_search_chats_projects')} placeholder={tr('desktop_search_chats_projects')} value={searchQuery} onChange={(event) => setSearchQuery(event.target.value)} onKeyDown={(event) => { if (event.key === 'Escape') { setSearchQuery(''); setSearchOpen(false); } }} /><button type="button" aria-label={tr('desktop_close_search')} onClick={() => { setSearchQuery(''); setSearchOpen(false); }}><Icon name="x" size={15} /></button></div>}

      {/* Electron drag regions discard pointer events. Keep every session control in
          an explicit no-drag region even if the title-bar geometry changes. */}
      <DragDropProvider
        sensors={(defaults) => defaults.map((sensor) => sensor === PointerSensor ? SESSION_POINTER_SENSOR : sensor)}
        onDragEnd={handleSessionDragEnd}
      >
      {sidebarMode !== 'home' ? modePanel?.(sidebarMode, normalizedSearch) ?? null : null}
      {homePanel ? <div className="desktop-home-view" role={splitHome ? 'region' : undefined}
        aria-labelledby={splitHome ? `${homeViewId}-chats` : undefined}
        hidden={sidebarMode !== 'home' || (splitHome && homeView !== 'chats')}>
        {homePanel}
      </div> : null}
      {(!splitHome || projectsVisited || projectListVisible) && <div className="desktop-home-view" role={splitHome ? 'region' : undefined}
        aria-labelledby={splitHome ? `${homeViewId}-projects` : undefined}
        hidden={!projectListVisible}>
      {projectReads?.failed ? <p className="sidebar-project-read-status" role="status">{tr('inbox_write_failed')}</p> : null}
      {sidebarMode === 'home' && <div style={{ padding: '16px 12px 14px' }}>
        <button
          className="sidebar-primary-action sidebar-new-chat"
          type="button"
          disabled={bridge.projectCreationOpen || editingProject !== null}
          onClick={() => { onOpenChat?.(); invoke(() => bridge.newSession()); }}
          style={{
            width: '100%', minHeight: 36, display: 'flex', alignItems: 'center', gap: 9,
            padding: '8px 10px', borderRadius: 10, border: 0, background: 'transparent',
            color: t.text, cursor: bridge.projectCreationOpen || editingProject !== null ? 'wait' : 'pointer', opacity: bridge.projectCreationOpen || editingProject !== null ? .5 : 1,
            textAlign: 'left', fontSize: 14, fontWeight: 500,
          }}
        >
          {editingProject
            ? <span className="beta-spinner" role="status" aria-label={tr('desktop_chat_opening_draft')} />
            : <DesktopIcon name="compose" size={18} color={t.accent} />}
          <span>{editingProject ? tr('desktop_chat_draft_loading') : tr('desktop_new_chat')}</span>
        </button>
      </div>}

      <nav className="no-drag desktop-sidebar-list" aria-label={tr('desktop_projects_sessions')} style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '0 10px 12px' }}>
        {pinnedSessions.length > 0 ? (
          <section aria-labelledby="pinned-sessions-heading" style={{ marginBottom: 24 }}>
            <h2 id="pinned-sessions-heading" className="sidebar-section-heading"><button type="button" aria-expanded={pinnedExpanded} onClick={() => setPinnedExpanded((value) => !value)} style={{ color: t.text4 }}>{tr('drawer_recents_pinned')} <Icon name="chevron" size={13} stroke={1.7} style={{ transform: pinnedExpanded ? 'none' : 'rotate(-90deg)' }} /></button></h2>
            {pinnedExpanded && pinnedSessions.filter((pinned) => {
              const current = bridge.bootstrap?.projectCatalogs?.[pinned.projectPath]?.sessions.find((session) => session.uuid === pinned.sessionId);
              return matchesSearch(current?.title || pinned.title || tr('remote_untitled')) || matchesSearch(basename(pinned.projectPath));
            }).map((pinned) => {
              const pinnedCatalog = bridge.bootstrap?.projectCatalogs?.[pinned.projectPath];
              const current = pinnedCatalog?.sessions.find((session) => session.uuid === pinned.sessionId);
              const title = current?.title || pinned.title || tr('remote_untitled');
              const metadata = !pinnedCatalog
                ? tr('remote_loading')
                : current
                  ? formatSessionMetadata(current.modified_rfc3339, current.message_count)
                  : tr('settings_linux_task_unavailable');
              const active = !scheduled && visibleSession?.projectPath === pinned.projectPath && visibleSession.sessionId === pinned.sessionId;
              const opening = openingSessionKey === `${pinned.projectPath}\0${pinned.sessionId}`;
              return (
                <SessionRow key={`${pinned.projectPath}-${pinned.sessionId}`} projectPath={pinned.projectPath}
                  session={current ?? { uuid: pinned.sessionId, title, modified_rfc3339: '', message_count: 0 }}
                  active={active} pinned pinnedSection opening={opening} status={bridge.sessionRuntimeStatus(pinned.sessionId)}
                  metadata={`${basename(pinned.projectPath)} · ${metadata}`}
                  readStatus={readStatusFor(current)}
                  onClick={() => openSidebarSession(pinned.projectPath, pinned.sessionId)}
                  onRename={() => prepareRename(pinned.projectPath, pinned.sessionId, title, current ? { scope: 'current', transcriptPath: current.path } : undefined)}
                  onPin={() => invoke(() => bridge.setSessionPinned(pinInput(pinned.projectPath, pinned.sessionId, title), false))}
                  onArchive={() => void prepareArchive(pinned.projectPath, pinned.sessionId, title, current ? { scope: 'current', transcriptPath: current.path } : undefined)} />
              );
            })}
          </section>
        ) : null}

        {globalSessions.length > 0 && <section aria-label={tr('drawer_search_section_sessions')}>
          <h2 style={{ padding: '8px', color: t.text4, fontSize: 11, fontWeight: 600, letterSpacing: '.04em' }}>{tr('drawer_search_section_sessions')}</h2>
          {(normalizedSearch ? globalSessions.filter(({ session }) => matchesSearch(session.title || tr('remote_untitled'))) : showAllSessions['global'] ? globalSessions : globalSessions.filter(({ session }, index) => index < 5 || !!unreadRow(session))).map(({ projectPath: workspace, session }) => {
            const pinned = pinnedKeys.has(`${workspace}\0${session.uuid}`);
            return <SessionRow key={session.uuid} projectPath={workspace} session={session}
              active={!scheduled && visibleSession?.projectPath === workspace && visibleSession?.sessionId === session.uuid}
              pinned={pinned} opening={openingSessionKey === `${workspace}\0${session.uuid}`}
              status={bridge.sessionRuntimeStatus(session.uuid)}
              readStatus={readStatusFor(session)}
              onClick={() => openSidebarSession(workspace, session.uuid)}
              onArchive={() => void prepareArchive(workspace, session.uuid, session.title || tr('desktop_chat_untitled_chat'), { scope: 'current', transcriptPath: session.path })}
              onRename={() => prepareRename(workspace, session.uuid, session.title || tr('desktop_chat_untitled_chat'), { scope: 'current', transcriptPath: session.path })}
              onPin={() => invoke(() => bridge.setSessionPinned(pinInput(workspace, session.uuid, session.title || tr('remote_untitled')), !pinned))} />;
          })}
          {!normalizedSearch && globalSessions.length > 5 && <button type="button" onClick={() => setShowAllSessions((current) => ({ ...current, global: !current.global }))} style={{ minHeight: 32, marginLeft: 30, padding: '5px 8px', border: 0, borderRadius: 7, background: 'transparent', color: t.text4, cursor: 'pointer', fontSize: 11.5 }}>
            {showAllSessions.global ? tr('chat_tool_show_less') : tr('desktop_chat_show_more', globalSessions.length - 5)}
          </button>}
        </section>}

        <section
          className="projects-sidebar-section"
          aria-labelledby="projects-heading"
          tabIndex={0}
          data-project-actions-visible={projectActionsVisible || projectsMenu !== null || undefined}
          onPointerEnter={revealProjectActions}
          onPointerLeave={scheduleProjectActionsHide}
          onFocusCapture={revealProjectActions}
          onBlurCapture={(event) => {
            const section = event.currentTarget;
            window.setTimeout(() => {
              if (!section.contains(document.activeElement)) scheduleProjectActionsHide();
            }, 0);
          }}
        >
          <div className="projects-sidebar-heading" style={{ minHeight: 35, padding: '3px 4px 5px 8px', display: 'flex', alignItems: 'center' }}>
            <h2 id="projects-heading" style={{ flex: 1, color: t.text4, fontSize: 12.5, fontWeight: 500, letterSpacing: '.01em' }}>{tr('drawer_entry_projects')}</h2>
            <div className="projects-sidebar-actions">
              <button
                ref={projectsMenuTriggerRef}
                type="button"
                className="sidebar-header-action projects-sidebar-action"
                tabIndex={projectActionsVisible || projectsMenu !== null ? 0 : -1}
                aria-label={tr('desktop_project_options')}
                aria-haspopup="menu"
                aria-expanded={projectsMenu !== null}
                title={tr('desktop_project_options')}
                onClick={(event) => openProjectsMenu(event.currentTarget)}
                style={{ width: 28, height: 28, display: 'grid', placeItems: 'center', border: 0, borderRadius: 7, background: 'transparent', color: t.text3, cursor: 'pointer' }}
              >
                <Icon name="more" size={16} stroke={2} />
              </button>
            <button
              type="button"
              className="sidebar-header-action projects-sidebar-action"
              tabIndex={projectActionsVisible || projectsMenu !== null ? 0 : -1}
              aria-label={tr('desktop_chat_add_project')}
              title={tr('desktop_chat_add_project')}
              onClick={() => invoke(bridge.addProject)}
              style={{ width: 28, height: 28, display: 'grid', placeItems: 'center', border: 0, borderRadius: 7, background: 'transparent', color: t.text3, cursor: 'pointer' }}
            >
              <Icon name="plus" size={17} stroke={1.8} />
            </button>
            </div>
          </div>

          {projectsMenu && projectsMenuPosition && createPortal(
            <div
              ref={projectsMenuRef}
              className="projects-sidebar-menu-layer"
              style={{ left: projectsMenuPosition.left, top: projectsMenuPosition.top }}
              onPointerEnter={revealProjectActions}
            >
              <div className="projects-sidebar-menu" role="menu" aria-label={tr('desktop_project_options')}>
                <button type="button" role="menuitem" className="projects-sidebar-menu-item" data-active={projectsMenu === 'organize' || undefined} onPointerEnter={() => setProjectsMenu('organize')} onClick={() => setProjectsMenu('organize')}>
                  <span>{tr('desktop_organize_sidebar')}</span><Icon name="chevronR" size={16} stroke={2.1} />
                </button>
                <button type="button" role="menuitem" className="projects-sidebar-menu-item" data-active={projectsMenu === 'sort' || undefined} onPointerEnter={() => setProjectsMenu('sort')} onClick={() => setProjectsMenu('sort')}>
                  <span>{tr('desktop_sort_chats')}</span><Icon name="chevronR" size={16} stroke={2.1} />
                </button>
              </div>
              {projectsMenu === 'organize' ? (
                <div className="projects-sidebar-menu projects-sidebar-submenu" role="menu" aria-label={tr('desktop_organize_sidebar')}>
                  <button type="button" role="menuitemradio" aria-checked={sidebarOrganization === 'project'} className="projects-sidebar-menu-item" onClick={() => chooseSidebarOrganization('project')}>
                    <span className="projects-sidebar-menu-check">{sidebarOrganization === 'project' ? <Icon name="check" size={17} stroke={2.5} /> : null}</span><span>{tr('desktop_by_project')}</span>
                  </button>
                  <button type="button" role="menuitemradio" aria-checked={sidebarOrganization === 'list'} className="projects-sidebar-menu-item" onClick={() => chooseSidebarOrganization('list')}>
                    <span className="projects-sidebar-menu-check">{sidebarOrganization === 'list' ? <Icon name="check" size={17} stroke={2.5} /> : null}</span><span>{tr('desktop_one_list')}</span>
                  </button>
                </div>
              ) : null}
              {projectsMenu === 'sort' ? (
                <div className="projects-sidebar-menu projects-sidebar-submenu" role="menu" aria-label={tr('desktop_sort_chats')}>
                  {([['priority', 'Priority'], ['updated', tr('model_detail_updated')], ['manual', tr('desktop_chat_manual_order')]] as const).map(([value, label]) => (
                    <button key={value} type="button" role="menuitemradio" aria-checked={chatSort === value} className="projects-sidebar-menu-item" onClick={() => chooseChatSort(value)}>
                      <span className="projects-sidebar-menu-check">{chatSort === value ? <Icon name="check" size={17} stroke={2.5} /> : null}</span><span>{label}</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>,
            document.body,
          )}

          {projects.length === 0 ? (
            <div style={{ padding: '12px 9px', color: t.text4, fontSize: 11.5, lineHeight: 1.5 }}>
              {tr('desktop_chat_add_project_description')}</div>
          ) : sidebarOrganization === 'list' ? (
            <div className="projects-one-list" aria-label={tr('desktop_chat_all_chats')}>
              {searchedProjectSessions.length === 0 ? (
                <div style={{ padding: '12px 9px', color: t.text4, fontSize: 11.5, lineHeight: 1.5 }}>{normalizedSearch ? tr('desktop_chat_no_chats') : tr('desktop_chat_loading_chats')}</div>
              ) : searchedProjectSessions.map(({ projectPath, projectId, session }) => {
                const pinned = pinnedKeys.has(`${projectPath}\0${session.uuid}`);
                const opening = openingSessionKey === `${projectPath}\0${session.uuid}`;
              return <SessionRow key={`${projectPath}\0${session.uuid}`} projectPath={projectPath} session={session}
                active={!scheduled && visibleSession?.projectPath === projectPath && visibleSession.sessionId === session.uuid}
                pinned={pinned} opening={opening} status={bridge.sessionRuntimeStatus(session.uuid)}
                readStatus={readStatusFor(session)}
                  onClick={() => openSidebarSession(projectPath, session.uuid)}
                onArchive={() => void prepareArchive(projectPath, session.uuid, session.title || tr('desktop_chat_untitled_chat'), { scope: 'current', transcriptPath: session.path })}
                onRename={() => prepareRename(projectPath, session.uuid, session.title || tr('desktop_chat_untitled_chat'), { scope: 'current', transcriptPath: session.path })}
                onPin={() => invoke(() => bridge.setSessionPinned(pinInput(projectPath, session.uuid, session.title || tr('remote_untitled')), !pinned))}
                reorderable={!opening && projectPath === projectId}
                sortableIndex={projectSessionIndices.get(`${projectPath}\0${session.uuid}`) ?? 0} />;
              })}
            </div>
          ) : visibleProjects.length === 0 ? (
            <div style={{ padding: '12px 9px', color: t.text4, fontSize: 11.5, lineHeight: 1.5 }}>{tr('desktop_chat_no_results')}</div>
          ) : visibleProjects.map((projectPath) => {
            const active = projectPath === selectedProject;
            const open = Boolean(normalizedSearch) || expandedProjects.has(projectPath);
            const catalog = bridge.bootstrap?.projectCatalogs?.[projectPath];
            const allSessions = rowsForProject(projectPath);
            const visibleSessions = normalizedSearch
              ? allSessions.filter(({ session }) => matchesSearch(basename(projectPath)) || matchesSearch(session.title || tr('remote_untitled')))
              : showAllSessions[projectPath] ? allSessions : allSessions.filter(({ session }, index) => index < 5 || !!unreadRow(session));
            const projectHasActiveWork = (bridge.bootstrap?.runtimes ?? []).some((runtime) => {
              if (runtime.projectPath !== projectPath) return false;
              const status = bridge.sessionRuntimeStatus(runtime.sessionId);
              return Boolean(status?.turnActive || status?.pendingInteractions);
            });
            return (
              <div key={projectPath} style={{ position: 'relative', marginBottom: 2 }}>
                <div className="sidebar-tree-row" style={{ position: 'relative' }}>
                  <button
                    type="button"
                    aria-expanded={open}
                    aria-controls={open ? `project-sessions-${encodeURIComponent(projectPath)}` : undefined}
                    title={projectPath}
                    onClick={() => {
                      const switchingProject = bridge.activeSession?.projectId !== projectPath || bridge.activeBotId !== undefined;
                      onOpenChat?.();
                      setExpandedProjects((current) => {
                        const next = new Set(current);
                        if (!switchingProject && next.has(projectPath)) next.delete(projectPath);
                        else next.add(projectPath);
                        return next;
                      });
                      if (switchingProject) invoke(() => bridge.openProject(projectPath));
                    }}
                    style={{
                      width: '100%', minHeight: 37, display: 'flex', alignItems: 'center', gap: 9,
                      padding: '7px 62px 7px 8px', border: 0, borderRadius: 8,
                      background: 'transparent', color: active ? t.text : t.text2,
                      cursor: 'pointer', textAlign: 'left',
                    }}
                  >
                    <DesktopIcon name="folder" size={16} color={active ? t.text2 : t.text3} />
                    <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 13, fontWeight: active ? 600 : 500 }}>{basename(projectPath)}</span>
                  </button>
                  <button
                    type="button"
                    className="sidebar-row-action"
                    data-visible={editingProject === projectPath ? 'true' : undefined}
                    disabled={editingProject !== null}
                    aria-label={tr('desktop_chat_edit_project', basename(projectPath))}
                    aria-busy={editingProject === projectPath || undefined}
                    title={tr('desktop_chat_open_draft')}
                    onClick={() => editProject(projectPath)}
                    style={{ position: 'absolute', right: 32, top: 5, width: 26, height: 26, display: 'grid', placeItems: 'center', border: 0, borderRadius: 6, background: 'transparent', color: t.text3, cursor: editingProject !== null ? 'wait' : 'pointer' }}
                  >
                    <Icon name="pencil" size={13} stroke={1.8} />
                  </button>
                  <button
                    type="button"
                    className="sidebar-row-action"
                    data-visible={menuProject === projectPath ? 'true' : undefined}
                    disabled={projectHasActiveWork}
                    aria-label={tr('desktop_chat_project_actions', basename(projectPath))}
                    aria-expanded={menuProject === projectPath}
                    onClick={() => setMenuProject((current) => current === projectPath ? null : projectPath)}
                    style={{ position: 'absolute', right: 4, top: 5, width: 26, height: 26, display: 'grid', placeItems: 'center', border: 0, borderRadius: 6, background: 'transparent', color: t.text3, cursor: projectHasActiveWork ? 'not-allowed' : 'pointer' }}
                  >
                    <Icon name="more" size={14} stroke={1.9} />
                  </button>
                </div>

                {menuProject === projectPath ? (
                  <div className="sidebar-project-menu" role="menu" style={{ margin: '2px 4px 5px 24px', padding: 4, borderRadius: 8, border: `0.5px solid ${t.border}`, background: t.windowBg, boxShadow: '0 8px 24px rgba(0,0,0,.18)' }}>
                    <button type="button" role="menuitem" disabled={projectHasActiveWork} onClick={() => { setMenuProject(null); invoke(() => bridge.removeProject(projectPath)); }} style={{ width: '100%', minHeight: 30, display: 'flex', alignItems: 'center', gap: 8, padding: '5px 7px', border: 0, borderRadius: 6, background: 'transparent', color: t.danger, cursor: projectHasActiveWork ? 'not-allowed' : 'pointer', textAlign: 'left', fontSize: 11.5 }}>
                      <Icon name="x" size={13} /> {tr('desktop_chat_remove_sidebar')}</button>
                  </div>
                ) : null}

                {open ? (
                  <div id={`project-sessions-${encodeURIComponent(projectPath)}`}>
                    {catalog?.error && allSessions.length === 0 ? (
                      <div style={{ padding: '8px 10px 8px 30px', color: t.danger, fontSize: 10.5 }}>{catalog.error}</div>
                    ) : !catalog ? (
                      <div style={{ padding: '8px 10px 8px 30px', color: t.text4, fontSize: 10.5 }}>{tr('drawer_sessions_loading')}</div>
                    ) : allSessions.length === 0 ? (
                      <div style={{ padding: '8px 10px 8px 30px', color: t.text4, fontSize: 10.5 }}>{tr('desktop_chat_no_saved_sessions')}</div>
                    ) : visibleSessions.map(({ projectPath: sessionPath, session }, sortableIndex) => {
                      const pinned = pinnedKeys.has(`${sessionPath}\0${session.uuid}`);
                      const opening = openingSessionKey === `${sessionPath}\0${session.uuid}`;
                      return (
                        <SessionRow
                          key={session.uuid}
                          projectPath={sessionPath}
                          session={session}
                          active={!scheduled && visibleSession?.projectPath === sessionPath && visibleSession.sessionId === session.uuid}
                          pinned={pinned}
                          opening={opening}
                          status={bridge.sessionRuntimeStatus(session.uuid)}
                          readStatus={readStatusFor(session)}
                          onClick={() => openSidebarSession(sessionPath, session.uuid)}
                          onArchive={() => void prepareArchive(sessionPath, session.uuid, session.title || tr('desktop_chat_untitled_chat'), { scope: 'current', transcriptPath: session.path })}
                          onRename={() => prepareRename(sessionPath, session.uuid, session.title || tr('desktop_chat_untitled_chat'), { scope: 'current', transcriptPath: session.path })}
                          onPin={() => invoke(() => bridge.setSessionPinned(pinInput(sessionPath, session.uuid, session.title || tr('remote_untitled')), !pinned))}
                          reorderable={!opening && sessionPath === projectPath}
                          sortableIndex={sortableIndex}
                        />
                      );
                    })}
                    {!normalizedSearch && allSessions.length > 5 ? (
                      <button type="button" onClick={() => setShowAllSessions((current) => ({ ...current, [projectPath]: !current[projectPath] }))} style={{ minHeight: 32, marginLeft: 30, padding: '5px 8px', border: 0, borderRadius: 7, background: 'transparent', color: t.text4, cursor: 'pointer', fontSize: 11.5 }}>
                        {showAllSessions[projectPath] ? tr('chat_tool_show_less') : tr('desktop_chat_show_more', allSessions.length - 5)}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </section>
        {archivedSessions.length > 0 && <details style={{ marginTop: 16, padding: '0 8px', color: t.text3 }}>
          <summary style={{ cursor: 'pointer', fontSize: 12 }}>{tr('desktop_chat_archived_count', archivedSessions.length)}</summary>
          {archivedSessions.map((session) => <button key={`${session.projectPath}-${session.sessionId}`} type="button" title={tr('desktop_chat_restore_open')} onClick={() => openSidebarSession(session.projectPath, session.sessionId)}
            style={{ display: 'flex', width: '100%', gap: 8, padding: '10px 0', border: 0, background: 'transparent', color: t.text2, textAlign: 'left', cursor: 'pointer' }}>
            <Icon name="archive" size={14} /><span>{session.title || tr('desktop_chat_archived_chat')}</span>
          </button>)}
        </details>}
      </nav>
      </div>}
      <DragOverlay
        className="sidebar-session-drag-overlay"
        dropAnimation={null}
        style={{ pointerEvents: 'none' }}
      >
        {(source) => {
          const data = source.data as { sessionTitle?: string; sessionMetadata?: string };
          const previewWidth = source.element?.getBoundingClientRect().width ?? sidebarWidth - 16;
          return (
            <div
              className="sidebar-session-drag-preview"
              aria-hidden="true"
              style={{
                width: previewWidth, minHeight: 43, display: 'grid', gap: 1,
                padding: '6px 64px 6px 30px', border: `1px solid ${t.border}`, borderRadius: 8,
                background: t.surfaceActive, color: t.text, boxShadow: '0 8px 22px rgba(0,0,0,.24)',
                fontSize: 13, fontWeight: 600, boxSizing: 'border-box',
              }}
            >
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{data.sessionTitle || tr('remote_untitled')}</span>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: t.text4, fontSize: 11, fontWeight: 400 }}>{data.sessionMetadata}</span>
            </div>
          );
        }}
      </DragOverlay>
      </DragDropProvider>
      </>}

      <div
        className="sidebar-resize-handle no-drag"
        role="separator"
        aria-label={tr('desktop_chat_resize_sidebar')}
        aria-orientation="vertical"
        aria-valuenow={Math.round(sidebarWidth)}
        aria-valuemin={SIDEBAR_MIN_WIDTH}
        aria-valuemax={SIDEBAR_MAX_WIDTH}
        tabIndex={0}
        onPointerDown={startSidebarResize}
        onPointerMove={resizeSidebar}
        onPointerUp={finishSidebarResize}
        onPointerCancel={finishSidebarResize}
        onLostPointerCapture={() => {
          resizingPointerRef.current = null;
          setResizingSidebar(false);
        }}
        onKeyDown={resizeSidebarWithKeyboard}
        onDoubleClick={() => setSidebarWidth(SIDEBAR_DEFAULT_WIDTH)}
        style={{ color: t.accent }}
      />
    </aside>
    {children}
    </div>
    </div>
    </div>
    {archiveTarget && <ArchiveChatDialog title={archiveTarget.title} jobs={archiveJobs} loading={archiveLoading} busy={archiving} error={archiveError} onClose={closeArchive} onConfirm={() => void confirmArchive()} onRetry={() => void retryArchive()} />}
    {renameTarget && <RenameSessionDialog title={renameTarget.title} busy={renamingSession || renameLoading} error={renameError} onClose={closeRename} onConfirm={(title) => void confirmRename(title)} />}
    </>
  );
}

function contextSummaryPreview(content: string): string {
  const line = content
    .split('\n')
    .map((part) => part.trim().replace(/^#{1,6}\s+/, '').replace(/^summary\s*:\s*/i, ''))
    .find(Boolean);
  if (!line) return tr('desktop_chat_context_preserved');
  return line.length > 76 ? `${line.slice(0, 73).trimEnd()}…` : line;
}

function contextSummaryStats(summary: ContextSummarySnapshot): string {
  const messages = summary.messagesBefore > 0
    ? summary.messagesAfter > 0
      ? tr('desktop_chat_messages_changed', summary.messagesBefore, summary.messagesAfter)
      : tr('desktop_chat_messages_summarized', summary.messagesBefore)
    : tr('desktop_chat_compacted_context');
  if (!summary.bytesSaved) return messages;
  const bytes = summary.bytesSaved < 1024
    ? `${summary.bytesSaved} B`
    : summary.bytesSaved < 1024 * 1024
      ? `${Math.round(summary.bytesSaved / 1024)} KB`
      : `${(summary.bytesSaved / (1024 * 1024)).toFixed(1)} MB`;
  return tr('desktop_chat_space_freed', messages, bytes);
}

export function ContextSummaryPanel({ summaries, selectedId, onSelect, onClose }: {
  summaries: readonly ContextSummarySnapshot[];
  selectedId: string | null;
  onSelect(id: string): void;
  onClose(): void;
}) {
  const t = useT();
  const selected = summaries.find((summary) => summary.id === selectedId) ?? summaries.at(-1);
  const selectedIndex = selected ? summaries.findIndex((summary) => summary.id === selected.id) : -1;

  return (
    <section
      id="context-summary-panel"
      className="no-drag context-summary-panel"
      role="dialog"
      aria-label={tr('desktop_chat_context_summaries')}
      style={{
        '--summary-panel-bg': t.surface,
        '--summary-panel-subtle': t.surfaceHover,
        '--summary-panel-active': t.surfaceActive,
        '--summary-panel-ring': t.borderStrong,
        '--summary-panel-divider': t.border,
        '--summary-panel-text': t.text,
        '--summary-panel-secondary': t.text3,
        '--summary-panel-muted': t.text4,
        '--summary-panel-accent': t.accent,
      } as CSSProperties}
    >
      <div className="context-summary-sidebar">
        <div className="context-summary-heading">
          <div>
            <strong>{tr('desktop_chat_context_summaries')}</strong>
            <span>{summaries.length ? tr('desktop_chat_saved_count', summaries.length) : tr('desktop_chat_no_saved_summary')}</span>
          </div>
        </div>
        <div className="context-summary-list" role="listbox" aria-label={tr('desktop_chat_saved_summaries')}>
          {[...summaries].reverse().map((summary, reverseIndex) => {
            const originalIndex = summaries.length - reverseIndex - 1;
            const current = selected?.id === summary.id;
            return (
              <button
                key={summary.id}
                type="button"
                role="option"
                aria-selected={current}
                className="context-summary-item"
                data-active={current ? 'true' : undefined}
                onClick={() => onSelect(summary.id)}
              >
                <span className="context-summary-item-icon" aria-hidden="true"><Icon name="summary" size={15} stroke={1.75} /></span>
                <span className="context-summary-item-copy">
                  <span className="context-summary-item-title">
                    {tr('desktop_chat_summary_number', originalIndex + 1)}
                    {reverseIndex === 0 ? <em>{tr('chat_agent_group_current')}</em> : null}
                  </span>
                  <span className="context-summary-item-preview">{contextSummaryPreview(summary.content)}</span>
                  <span className="context-summary-item-meta">{contextSummaryStats(summary)}</span>
                </span>
                <Icon name="chevronR" size={13} stroke={1.8} />
              </button>
            );
          })}
          {summaries.length === 0 ? (
            <div className="context-summary-empty-list">
              <span aria-hidden="true"><Icon name="summary" size={19} stroke={1.6} /></span>
              <p>{tr('desktop_chat_summary_after_compaction')}</p>
            </div>
          ) : null}
        </div>
      </div>

      <article className="context-summary-detail">
        <div className="context-summary-detail-heading">
          <div>
            <span>{tr('desktop_chat_context_summary')}</span>
            <strong>{selected ? tr('desktop_chat_summary_number', selectedIndex + 1) : tr('desktop_chat_no_summary')}</strong>
          </div>
          <button type="button" className="context-summary-close" aria-label={tr('desktop_chat_close_summaries')} onClick={onClose}>
            <Icon name="x" size={14} stroke={1.8} />
          </button>
        </div>
        {selected ? (
          <>
            <div className="context-summary-detail-meta">{contextSummaryStats(selected)}</div>
            <div className="context-summary-markdown"><MarkdownContent text={selected.content} /></div>
          </>
        ) : (
          <div className="context-summary-empty-detail">
            <span aria-hidden="true"><Icon name="summary" size={24} stroke={1.45} /></span>
            <strong>{tr('desktop_chat_no_compacted_context')}</strong>
            <p>{tr('desktop_chat_compacted_context_description')}</p>
          </div>
        )}
      </article>
    </section>
  );
}

/** Context utilities live with the pinned summary instead of the topbar. */
export function SummaryContextActions({ bridge }: { bridge: UseBridge }) {
  const t = useT();
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const summaries = bridge.conversation.summaries ?? [];
  const compacting = bridge.conversation.activeCompactionId != null;
  const close = () => { setSummaryOpen(false); triggerRef.current?.focus(); };

  useEffect(() => {
    setSummaryOpen(false);
    setSelectedId(null);
  }, [bridge.conversation.sessionKey]);

  useEffect(() => {
    if (!summaryOpen) return;
    panelRef.current?.querySelector<HTMLButtonElement>('.context-summary-close')?.focus();
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !panelRef.current?.contains(event.target) && !triggerRef.current?.contains(event.target)) setSummaryOpen(false);
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [summaryOpen]);

  return <section className="runtime-summary-section runtime-context-actions" aria-label={tr('desktop_chat_context')}
    style={{ '--context-action-hover': t.surfaceHover, '--context-action-ring': t.borderStrong } as CSSProperties}>
    <h2>{tr('desktop_chat_context')}</h2>
    <button ref={triggerRef} type="button" aria-label={tr('desktop_chat_open_summaries')} aria-expanded={summaryOpen} aria-controls="context-summary-panel"
      onClick={() => { setSelectedId(summaries.at(-1)?.id ?? null); setSummaryOpen(true); }}>
      <Icon name="summary" size={16} /><span>{tr('desktop_chat_context_summaries')}</span>
      <span className="runtime-context-count">{summaries.length}</span>
    </button>
    <button type="button" aria-label={tr('desktop_chat_compact_conversation')} disabled={!bridge.activeSession || bridge.sessionLoading || compacting}
      onClick={() => { invoke(() => bridge.forceCompact()); }}>
      <Icon name="summary-list" size={16} /><span>{compacting ? tr('desktop_chat_compacting') : tr('desktop_chat_compact')}</span>
    </button>
    {summaryOpen && createPortal(<div ref={panelRef} className="runtime-context-detail" data-runtime-summary-owned="true"
      onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); } }}>
      <ContextSummaryPanel summaries={summaries} selectedId={selectedId} onSelect={setSelectedId} onClose={close} />
    </div>, document.body)}
  </section>;
}

export function BetaTopBar({ bridge, bot, app, browserToggle, runtimeCenterOpen, onToggleRuntimeCenter, terminalOpen = false, terminalAvailable = false, onToggleTerminal, sideChatOpen = false, sideChatAvailable = false, onToggleSideChat }: {
  browserToggle?: { open:boolean; label:string; toggle():void };
  sideChatOpen?: boolean;
  sideChatAvailable?: boolean;
  onToggleSideChat?(): void;
  terminalOpen?: boolean;
  terminalAvailable?: boolean;
  onToggleTerminal?(): void;
  bridge: UseBridge;
  /** Set while a chat of a Bot is on screen: the chat belongs to the Bot, not to a project folder. */
  bot?: { botId: string; name: string; onOpen(): void };
  app?: { name: string; onOpen(): void };
  runtimeCenterOpen: boolean;
  onToggleRuntimeCenter(): void;
}) {
  const t = useT();
  const inspectorOpen = bridge.runtimeCenter.inspectorOpen;
  const panelOpen = sideChatOpen || inspectorOpen;
  const panelLabel = sideChatOpen ? tr('desktop_navigation_hide_side') : sideChatAvailable && !inspectorOpen ? tr('desktop_chat_reopen_side_chat') : tr('desktop_toggle_right_panel');
  const projectPath = bridge.activeSession?.projectId !== undefined
    ? bridge.activeSession.projectId ?? undefined
    : bridge.bootstrap?.conversationSpaces.navigation[bridge.bootstrap.conversationSpaces.activeMode].projectId ?? undefined;
  const sessionTitle = bridge.bootstrap?.projectCatalogs?.[bridge.activeSession?.projectPath ?? '']?.sessions.find((session) => session.uuid === bridge.activeSession?.sessionId)?.title;
  const remoteState = useRemoteControl();
  const remote = remoteIndicator(remoteState.sessions, bridge.activeSession?.sessionId);
  const owner = bridge.bootstrap?.conversationSpaces.sessions.find((entry) => entry.sessionId === bridge.activeSession?.sessionId);
  const sourceLabel = owner?.handoff && tr('desktop_handoff_source', owner.handoff.sourceMode === 'chat' ? 'Chat' : 'Code', owner.handoff.sourceSessionId);
  const handoffLabel = bridge.handoffPending ? tr('desktop_handoff_cancel') : tr('desktop_handoff_retry');

  const topbarActionTokens = {
    '--topbar-action-focus': t.surfaceHover,
    '--topbar-action-active': t.surfaceHover,
    '--topbar-action-ring': t.borderStrong,
    '--topbar-action-color': t.text3,
    '--topbar-action-hover-color': t.text,
    '--topbar-action-active-color': t.text,
  } as CSSProperties;
  return (
    <header className="drag-region desktop-topbar" style={{ '--toolbar-material': t.sidebarBg, '--topbar-project-color': t.text2, '--topbar-project-surface': t.surfaceHover } as CSSProperties}>
      <div className="desktop-topbar-project" title={bot?.name ?? app?.name ?? projectPath}>
        {bot ? <button type="button" className="no-drag desktop-topbar-action" aria-haspopup="dialog" aria-label={tr('bots_chat_open_bot')} title={tr('bots_chat_open_bot')} onClick={event => { event.currentTarget.focus(); bot.onOpen(); }} style={topbarActionTokens}><AgentAvatar agentId={bot.botId} size={20} /></button> : app ? <button type="button" className="no-drag desktop-topbar-action" aria-label={tr('apps_library')} title={tr('apps_library')} onClick={app.onOpen} style={topbarActionTokens}><DesktopIcon name="apps" size={19}/></button> : <span className="desktop-topbar-project-icon" aria-hidden="true"><DesktopIcon name="folder" size={17} /></span>}
        <span className="desktop-topbar-title" style={{ color: t.text }}>{bot?.name || app?.name || sessionTitle || basename(projectPath)}</span>
      </div>
      {sourceLabel && owner?.handoff && <button type="button" className="no-drag desktop-topbar-action" title={sourceLabel} disabled={bridge.sessionLoading} onClick={() => { void bridge.openHandoffSource(owner.handoff!); }} style={{ ...topbarActionTokens, width: 'auto', maxWidth: 220, minWidth: 0, padding: '0 8px', fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{sourceLabel}</button>}
      {!bot && !app && owner && (bridge.handoffPending || bridge.handoffRetryAvailable) && <button type="button" className="no-drag desktop-topbar-action"
        disabled={bridge.sessionLoading || (!bridge.connected && !bridge.handoffPending)}
        title={handoffLabel}
        onClick={() => { void (bridge.handoffPending ? bridge.cancelSessionHandoff() : bridge.prepareSessionHandoff()); }}
        style={{ ...topbarActionTokens, width: 'auto', padding: '0 8px', whiteSpace: 'nowrap', fontSize: 11 }}>
        {handoffLabel}
      </button>}
      {!bot && bridge.handoffRetryAvailable && <button type="button" className="no-drag desktop-topbar-action" title={tr('desktop_handoff_cancel')} aria-label={tr('desktop_handoff_cancel')} onClick={() => { void bridge.cancelSessionHandoff(); }} style={topbarActionTokens}>×</button>}
      {remote && (
        <span className="no-drag desktop-topbar-remote" role="status" data-remote-viewers={remote.viewers}
          aria-label={remote.viewers > 0 ? tr('desktop_chat_remote_viewers', remote.viewers) : tr('desktop_chat_remote_enabled')}
          style={{ flexShrink: 0, padding: '2px 9px', borderRadius: 99, fontSize: 12, fontWeight: 500, color: t.ok, background: t.surfaceHover, whiteSpace: 'nowrap' }}>
          {remote.text}
        </span>
      )}
      {browserToggle && <button type="button" className="no-drag desktop-topbar-action"
        title={browserToggle.label} aria-label={browserToggle.label} aria-pressed={browserToggle.open}
        data-active={browserToggle.open || undefined} style={topbarActionTokens} onClick={browserToggle.toggle}>
        <svg aria-hidden="true" viewBox="0 0 24 24" width="19" height="19" stroke="currentColor" strokeWidth="1.6" fill="none">
          <circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18"/>
        </svg>
      </button>}
      <button
        className="no-drag desktop-topbar-action"
        type="button"
        data-runtime-center-trigger="true"
        aria-label={tr('desktop_chat_toggle_summary')}
        title={tr('desktop_chat_toggle_summary')}
        aria-controls="runtime-center-overview"
        aria-expanded={runtimeCenterOpen}
        aria-pressed={runtimeCenterOpen}
        data-active={runtimeCenterOpen ? 'true' : undefined}
        onClick={onToggleRuntimeCenter}
        style={topbarActionTokens}
      ><DesktopIcon name="topbar-summary" size={19} /></button>
      <button type="button" className="no-drag desktop-topbar-action" aria-label={tr('desktop_toggle_terminal')} title={`${tr('desktop_toggle_terminal')} (Ctrl+\`)`} aria-controls="desktop-terminal" aria-expanded={terminalOpen} aria-pressed={terminalOpen} disabled={!terminalAvailable} data-active={terminalOpen ? 'true' : undefined} onClick={onToggleTerminal} style={topbarActionTokens}><DesktopIcon name="topbar-terminal" size={19} /></button>
      <div id="runtime-inspector-topbar-controls" className="no-drag runtime-inspector-topbar-controls" style={topbarActionTokens} />
      <button
        className="no-drag desktop-topbar-action desktop-inspector-trigger"
        type="button"
        data-runtime-inspector-trigger="true"
        aria-label={panelLabel}
        title={panelLabel}
        aria-controls={sideChatOpen ? 'side-chat-panel' : 'runtime-inspector'}
        aria-expanded={panelOpen}
        aria-pressed={panelOpen}
        data-active={panelOpen ? 'true' : undefined}
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          if (sideChatOpen || (sideChatAvailable && !inspectorOpen)) { onToggleSideChat?.(); return; }
          bridge.setRuntimeInspectorOpen(!inspectorOpen);
          // The inspector is still sliding in; focusing must not scroll its
          // clipped container and jump the panel straight to its resting position.
          if (!inspectorOpen) window.requestAnimationFrame(() => {
            (document.querySelector<HTMLElement>('[data-runtime-inspector-active="true"]')
              ?? document.querySelector<HTMLElement>('.runtime-inspector-landing button')
              ?? document.querySelector<HTMLElement>('.runtime-panel-hide'))?.focus({ preventScroll: true });
          });
        }}
        style={topbarActionTokens}
      ><DesktopIcon name={panelOpen ? 'topbar-inspector-open' : 'topbar-inspector-closed'} size={19} /></button>
    </header>
  );
}

function nativeAudioApi(): NativeAudioApi | undefined {
  return typeof window === 'undefined' ? undefined : window.lingxi?.audio;
}

function modelLabel(model?: string | null): string {
  if (!model) return tr('composer_select_model');
  return modelReference(model).label;
}

function activeModelLabel(model?: string | null, source?: string | null): string {
  return modelLabel(source ?? model);
}

function reasoningSelectionKey(selection: ReasoningSelectionDto): string {
  return JSON.stringify(selection);
}

function modelSupportsFastMode(detail?: ModelDetailsDto): boolean {
  if (detail?.supports_fast_mode !== true) return false;
  const modelId = detail.model_id.toLowerCase();
  return modelId.includes('claude-opus-4-7')
    || modelId.includes('claude-opus-4-8')
    || modelId.includes('claude-opus-5');
}

type FilePickerState = {
  source: 'mention' | 'button';
  query: string;
  view: 'all' | 'files';
};

type ModelPickerSubmenu = 'model' | 'effort' | 'speed' | null;
type ModelPickerSection = Exclude<ModelPickerSubmenu, null>;

type RichPromptSnapshot = {
  text: string;
  files: string[];
};

type ComposerDraft = RichPromptSnapshot & {
  html: string;
  images: ImageAttachment[];
};

const FILE_MENTION_SELECTOR = '[data-file-mention]';
const ZERO_WIDTH_SPACE = '\u200b';

function richPromptText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return (node.nodeValue ?? '').split(ZERO_WIDTH_SPACE).join('');
  if (node instanceof HTMLElement && node.dataset.contextMention) {
    const mention = parseContextMentionHref(node.dataset.contextMention);
    return mention ? contextMentionMarkdown(mention) : node.textContent ?? '';
  }
  if (node instanceof HTMLElement && node.matches(FILE_MENTION_SELECTOR)) return '';
  if (node instanceof HTMLBRElement) return '\n';

  const parts: string[] = [];
  let hasText = false;
  let endsWithNewline = false;
  for (const child of node.childNodes) {
    const next = richPromptText(child);
    if (
      child instanceof HTMLElement
      && /^(DIV|P)$/.test(child.tagName)
      && hasText
      && !endsWithNewline
    ) {
      parts.push('\n');
      endsWithNewline = true;
    }
    parts.push(next);
    if (next.length > 0) {
      hasText = true;
      endsWithNewline = next.endsWith('\n');
    }
  }
  return parts.join('');
}

function richPromptSnapshot(editor: HTMLElement): RichPromptSnapshot {
  const files = [...editor.querySelectorAll<HTMLElement>(FILE_MENTION_SELECTOR)]
    .map((token) => token.dataset.fileMention)
    .filter((path): path is string => Boolean(path));
  return { text: richPromptText(editor), files: [...new Set(files)] };
}

function editorSelection(editor: HTMLElement): Range {
  const selection = window.getSelection();
  if (selection?.rangeCount) {
    const current = selection.getRangeAt(0);
    if (editor.contains(current.commonAncestorContainer)) return current.cloneRange();
  }
  const end = document.createRange();
  end.selectNodeContents(editor);
  end.collapse(false);
  return end;
}

function applyEditorSelection(range: Range): void {
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function createFileMention(path: string, color: string): HTMLElement {
  const token = document.createElement('a');
  token.href = contextMentionHref({ kind: path.endsWith('/') ? 'folder' : 'file', target: path, name: basename(path.replace(/\/$/, '')) });
  token.className = 'beta-file-mention';
  token.dataset.fileMention = path;
  token.contentEditable = 'false';
  token.title = path;
  token.setAttribute('aria-label', tr(path.endsWith('/') ? 'desktop_chat_folder_mention' : 'desktop_chat_file_mention', path));
  token.style.color = color;

  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('viewBox', '0 0 18 18');
  icon.setAttribute('width', '18');
  icon.setAttribute('height', '18');
  icon.setAttribute('fill', 'none');
  icon.setAttribute('stroke', 'currentColor');
  icon.setAttribute('stroke-width', '1.45');
  icon.setAttribute('stroke-linecap', 'round');
  icon.setAttribute('stroke-linejoin', 'round');
  icon.setAttribute('aria-hidden', 'true');
  const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
  circle.setAttribute('cx', '9');
  circle.setAttribute('cy', '9');
  circle.setAttribute('r', '7');
  const file = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  file.setAttribute('d', 'M6.5 5.25h4l2.25 2.25v5.25H6.5zM10.5 5.25V7.5h2.25');
  icon.append(circle, file);

  const label = document.createElement('span');
  label.textContent = basename(path.replace(/\/$/, ''));
  token.append(icon, label);
  return token;
}

export function BetaComposer({ bot, onOpenBotVoice, sideChat, localAppDraft, onLocalAppDraftConsumed, bridge, ready, onOpenSettings, onOpenSettingsPage, onSetTheme, onOpenProviderSettings, onCreateSide }: {
  bridge: UseBridge;
  ready: boolean;
  bot?: Pick<BotUi, 'botId' | 'revision' | 'voice' | 'name'>;
  onOpenBotVoice?(botId: string): void;
  sideChat?: { controller: SideChatsController; side: NonNullable<SideChatsController['selected']> };
  onCreateSide?(input?: string): Promise<unknown>;
  localAppDraft?: LocalAppDraft;
  onLocalAppDraftConsumed?(nonce: number): void;
  onOpenSettings(): void;
  onOpenSettingsPage(pageId: string): void;
  onSetTheme(theme: 'dark' | 'light'): void;
  onOpenProviderSettings(providerId: string, modelReference: string, restoreFocus: () => void): void;
}) {
  const t = useT();
  const [text, setText] = useState('');
  const shownSuggestionUuids = useRef(new Set<string>());
  const [rejectedSuggestionUuid, setRejectedSuggestionUuid] = useState<string | null>(null);
  const [suggestionWindowFocused, setSuggestionWindowFocused] = useState(() => typeof document !== 'undefined' && document.hasFocus());
  const [promptComposing, setPromptComposing] = useState(false);
  const [promptCursorOffset, setPromptCursorOffset] = useState(0);
  const menus = useComposerMenus();
  const { modelOpen, setModelOpen, setModelSubmenu, permissionOpen, setPermissionOpen } = menus;
  const [fusionChoice, setFusionChoice] = useState<{ sessionId: string | null; reference: FusionStrategyRefDto | null } | null>(null);
  const [slashQuery, setSlashQuery] = useState<string | null>(null);
  const [filePicker, setFilePicker] = useState<FilePickerState | null>(null);
  const [fileResults, setFileResults] = useState<string[]>([]);
  const [fileResultsTruncated, setFileResultsTruncated] = useState(false);
  const [fileSearchStatus, setFileSearchStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [fileResultIndex, setFileResultIndex] = useState(0);
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [selectedFiles, setSelectedFiles] = useState<string[]>([]);
  const [imageReads, setImageReads] = useState(0);
  const [localImages, setLocalImages] = useState<ImageAttachment[]>([]);
  const imageAttachments = sideChat?.side.images ?? localImages;
  const setImageAttachments: typeof setLocalImages = sideChat
    ? update => sideChat.controller.images(sideChat.side.id, update)
    : setLocalImages;
  const [imageNotice, setImageNotice] = useState<string | null>(null);
  const [sendFailure, setSendFailure] = useState<{ sessionId: string | null; message: string } | null>(null);
  const [imageDragActive, setImageDragActive] = useState(false);
  const [voiceState, setVoiceState] = useState<'idle' | 'listening' | 'unsupported' | 'denied'>('idle');
  const [audioGuidance, setAudioGuidance] = useState<ComposerGuidance | null>(null);
  const [flowMode, setFlowMode] = useState(false);
  const [flowState, setFlowState] = useState<VoiceFlowState>(DEFAULT_VOICE_FLOW_STATE);
  const [slashResultIndex, setSlashResultIndex] = useState(0);
  /** The widget the next prompt follows up on; cleared on send or session switch. */
  const [visualizationChip, setVisualizationChip] = useState<VisualizationContextChip | null>(null);
  const input = useRef<HTMLDivElement>(null);
  const promptHistory = useRef<{ entries: string[]; index: number; html: string } | null>(null);
  const submittedDrafts = useRef(new WeakMap<DesktopTurnToken, ComposerDraft>());
  const withdrawing = useRef(new Set<string>());
  const editingSideRevision = useRef<number | null>(null);
  const commandMirror = useRef<HTMLDivElement>(null);
  const fileControl = useRef<HTMLDivElement>(null);
  const fileButton = useRef<HTMLButtonElement>(null);
  const fileSearchInput = useRef<HTMLInputElement>(null);
  const imageFileInput = useRef<HTMLInputElement>(null);
  const slashControl = useRef<HTMLDivElement>(null);
  const dictationInsertionRange = useRef<Range | null>(null);
  const flowControllerRef = useRef<VoiceFlowController | null>(null);
  const flowOwnerSessionId = useRef<string | null>(null);
  const flowOwnerMode = useRef<'realtime' | 'standard' | null>(null);
  const flowDuplex = useRef(false);
  const realtimeRequestId = useRef<string>();
  const realtimeSelection = useRef<{ key: string; revision: number }>();
  const closingAudio = useRef(false);
  const flowQuotaConfirmed = useRef(false);
  const standardFlow = useRef<{
    owner: { sessionId: string; leaseId: string };
    revision: number;
    operation: FlowOperation;
    retained: boolean;
    release(): Promise<void>;
  } | null>(null);
  const flowStartGeneration = useRef(0);
  const fileSearchRequest = useRef(0);
  const savedEditorSelection = useRef<Range | null>(null);
  const activeMentionRange = useRef<Range | null>(null);
  const mentionDismissed = useRef(false);
  const activeSlashRange = useRef<Range | null>(null);
  const activeSlashQuery = useRef<string | null>(null);
  const slashDismissed = useRef(false);
  const imageAttachmentsRef = useRef<ImageAttachment[]>([]);
  const draftsBySession = useRef(new Map<string, ComposerDraft>());
  const draftSessionId = useRef<string | null>(null);
  const imageDraftGeneration = useRef(0);
  const composerDraftRevision = useRef(0);
  const sessionDraftGenerations = useRef(new Map<string, number>());
  const draftGenerationFor = (sessionId: string | null) => sessionId ? sessionDraftGenerations.current.get(sessionId) ?? 0 : 0;
  const bumpDraftGeneration = (sessionId: string | null) => {
    if (!sessionId) return;
    sessionDraftGenerations.current.set(sessionId, draftGenerationFor(sessionId) + 1);
  };
  const markDraftEdited = () => {
    composerDraftRevision.current += 1;
    bumpDraftGeneration(draftSessionId.current);
  };
  imageAttachmentsRef.current = imageAttachments;
  const activeSessionId = sideChat?.side.conversation.sessionKey ?? bridge.activeSession?.sessionId ?? null;
  const selectedFusion = fusionChoice?.sessionId === activeSessionId ? fusionChoice.reference : null;
  const fusionDraft = FUSION_AVAILABLE && /^\s*\/fusion(?:\s|$)/i.test(text) && !/^\s*\/fusion\s+(?:setup|clean)\s*$/i.test(text);
  const typedFusion = useMemo(() => {
    if (!FUSION_AVAILABLE) return undefined;
    try { return fusionInvocation(text)?.strategy; } catch { return undefined; }
  }, [text]);
  const audio = sideChat ? undefined : nativeAudioApi();
  const botAudio = audio?.botVoice;
  const voicePrefs = bridge.bootstrap?.settings.voice ?? audioConfigurationDefaults();
  const audioSnapshot = bridge.audioSnapshot ?? defaultNativeAudioSnapshot();
  const nativeVoiceBusy = !sideChat && (flowMode || audioSnapshot.activeRecordingCount > 0 || audioSnapshot.activePlaybackCount > 0);
  useLayoutEffect(() => {
    if (!nativeVoiceBusy) return;
    return browserAudio.reserveNative();
  }, [nativeVoiceBusy]);
  const lastAudioOperation = useRef<FlowOperation['kind']>('recognition');
  const voice = composerVoice(voicePrefs, audioSnapshot, bridge.bootstrap?.providerAccountSnapshot, activeSessionId, lastAudioOperation.current);
  const { dictation, conversation: conversationAudioGate, selectionKeys, inputBlock, flowBlock } = voice;
  const { checked: gateSnapshot, gate: inputAudioGate } = dictation;
  const dictationKey = JSON.stringify([activeSessionId, bridge.bootstrap?.settings.voiceRevision, dictation.selectionKey]);
  const canDictate = canStartAudio(inputAudioGate);
  const chatTarget = chatRecordingDestination(bridge.audioSnapshot, bridge.desktop.currentModel, activeSessionId);
  const recordingTarget = recordingDestination(bridge.audioSnapshot, voicePrefs, activeSessionId, bridge.bootstrap?.settings.voiceRevision ?? 0);
  const [recordedTurn, setRecordedTurn] = useState(false);
  const recordingReview = useMemo<RecordingReview>(() => ({}), [activeSessionId, bridge.bootstrap?.providerAccountSnapshot?.storeScope]);
  const quotaName = audioGuidance?.dictation ? audioGuidance.dictation.accountName
    : audioGuidance?.quotaOperation && voice.accountName(audioGuidance.quotaOperation);
  const flowPreferences = {
    configuration: voicePrefs, revision: bridge.bootstrap?.settings.voiceRevision ?? 0,
    selectionKeys, matches: voice.matches, blocked: conversationAudioGate.quotaOperation,
    providerSpeech: !!bridge.audioSnapshot && resolveNativeAudioRoute(voicePrefs, bridge.audioSnapshot, 'speech').effective?.source === 'provider',
  };
  const voicePrefsRef = useRef(flowPreferences);
  voicePrefsRef.current = flowPreferences;
  const showBlockedAudio = (gate: typeof inputAudioGate) => {
    setAudioGuidance(voice.fromGate(blockedAudioGuidance(gate, () => bridge.audioRequest({ type: 'get_snapshot' }))));
  };
  useLayoutEffect(() => {
    setAudioGuidance(current => current?.gateKey || current?.dictation?.key === dictationKey ? current : null);
  }, [dictationKey, selectionKeys.speech, selectionKeys.realtime]);
  useLayoutEffect(() => { setAudioGuidance(voice.clearRecovered); }, [inputBlock, flowBlock]);
  // Announce before starting asynchronous teardown. Dismissal lasts until
  // this credential's block changes, even when unrelated usage refreshes.
  const exhaustedOperation = audio && activeSessionId && !bridge.sessionLoading
    && (activeSessionId === audioSnapshot.sessionContext?.sessionId || (!audioSnapshot.sessionContext && gateSnapshot !== audioSnapshot))
    ? conversationAudioGate.quotaOperation ?? inputAudioGate.quotaOperation : undefined;
  const exhaustedKey = flowBlock ?? inputBlock;
  useLayoutEffect(() => {
    if (exhaustedOperation) setAudioGuidance(voice.fromGate(quotaGuidance(exhaustedOperation)));
  }, [exhaustedKey, exhaustedOperation]);
  useEffect(() => {
    if (!canDictate) return;
    setVoiceState(state => state === 'denied' ? 'idle' : state);
    setAudioGuidance(guide => guide?.titleKey === 'audio_guide_permission_title' ? null : guide);
  }, [canDictate]);
  const dictationRun = useRef<DictationRun | null>(null);
  const dictationSessionId = useRef<string | null>(null);
  const autoplayOwner = useRef<NativeAudioOwner | null>(null);
  const autoplaySubscription = useRef<(() => void) | null>(null);
  const activeAudioSessionId = useRef(activeSessionId);
  activeAudioSessionId.current = activeSessionId;
  const flowModeRef = useRef(flowMode);
  flowModeRef.current = flowMode;
  const standardListeningRef = useRef(false);

  // A new Bot, account, session or settings revision invalidates both the
  // pending subscription and the replay control. Only the active tab may speak.
  const [replyState, setReplyState] = useState<BotSpeechState>('idle');
  const [replyProblem, setReplyProblem] = useState<BotVoiceProblem>();
  const context = bridge.audioSnapshot?.sessionContext;
  const replySelection = bot && voiceSelection(resolveBotVoice(voicePrefs, bot.voice ?? defaultBotVoice,
    context?.accountScope).configuration.speech, audioSnapshot, bridge.bootstrap?.providerAccountSnapshot);
  const replyKey = bot && !sideChat && audio && activeSessionId && !bridge.sessionLoading
    ? JSON.stringify([bot.botId, bot.revision, activeSessionId, bridge.bootstrap?.settings.voiceRevision,
        context?.accountScope, context?.profileId, replySelection?.key]) : undefined;
  const replyEnv = useRef<() => BotSpeechEnvironment | undefined>(() => undefined);
  replyEnv.current = () => {
    if (!bot || !activeSessionId || !replyKey || document.hidden || flowOwnerSessionId.current || standardListeningRef.current
      || bridge.bootstrap?.settings.audioConfigurationError || !bridge.audioSnapshot
      || context && context.sessionId !== activeSessionId) return;
    return { global: voicePrefs, preferences: bot.voice ?? defaultBotVoice, snapshot: bridge.audioSnapshot,
      directory: bridge.bootstrap?.providerAccountSnapshot,
      owner: { sessionId: activeSessionId, botId: bot.botId, botRevision: bot.revision,
        voiceRevision: bridge.bootstrap?.settings.voiceRevision ?? 0, accountScope: context?.accountScope, profileId: context?.profileId } };
  };
  const replyPlayer = useRef<BotReplyPlayer>();
  useLayoutEffect(() => {
    setReplyState('idle');
    setReplyProblem(undefined);
    if (!replyKey) return;
    const player: BotReplyPlayer = new BotReplyPlayer(bridge, () => replyPlayer.current === player ? replyEnv.current() : undefined,
      (state, problem) => {
        if (replyPlayer.current === player) { setReplyState(state); setReplyProblem(problem); }
      });
    replyPlayer.current = player;
    const hide = () => { if (document.hidden) player.stop(); };
    document.addEventListener('visibilitychange', hide);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      replyPlayer.current = undefined;
      player.clear();
    };
  }, [replyKey, bridge.subscribeTrackedSpeech, bridge.audioExecute, bridge.audioCancel, bridge.audioRequest]);
  const botSpeaking = replyState === 'playing' || replyState === 'stopping' || replyState === 'unconfirmed';

  const slashCommands = useMemo(
    () => filterSlashCommands(bridge.desktop.slashCommands, slashQuery ?? ''),
    [bridge.desktop.slashCommands, slashQuery],
  );
  const contextCatalog = useMemo(() => mentionCatalog({
    skills: bridge.skillsEvent?.skills,
    skillCatalog: bridge.skillCatalogEvent?.catalog_json,
    pluginCatalog: bridge.pluginCatalogEvent?.catalog_json,
    effectiveSettings: bridge.settingsSnapshotEvent?.effective_json,
  }), [bridge.skillsEvent, bridge.skillCatalogEvent, bridge.pluginCatalogEvent, bridge.settingsSnapshotEvent]);
  const mentionEntries = useMemo(() => mentionMenuEntries({
    query: filePicker?.query ?? '', filesOnly: filePicker?.view === 'files', files: fileResults,
    catalog: contextCatalog, running: bridge.running, planActive: bridge.desktop.planActive,
    goalAvailable: !sideChat && bridge.desktop.slashCommands.some((entry) => entry.name === 'goal' && !entry.hidden),
    goalHasAttachments: selectedFiles.length > 0 || imageAttachments.length > 0,
  }), [filePicker?.query, filePicker?.view, fileResults, contextCatalog, bridge.running, bridge.desktop.planActive, bridge.desktop.slashCommands, selectedFiles.length, imageAttachments.length]);
  const currentModelDetail = bridge.desktop.modelDetails.find(detail => detail.reference === bridge.desktop.currentModel);

  const commandContext: DesktopCommandContext = useMemo(() => ({
    setModel: (model) => bridge.setModel(model),
    knownModel: (model) => bridge.desktop.models.includes(model),
    setPermissionMode: bridge.setPermissionMode,
    setReasoningLevel: (id) => bridge.setReasoningSelection({ type: 'level', id }),
    setReasoningAutomatic: () => bridge.setReasoningSelection({ type: 'automatic' }),
    setFastMode: (enabled) => bridge.setFastMode(enabled),
    fastMode: () => bridge.desktop.fastMode,
    setTheme: (theme) => onSetTheme(theme),
    openModelPicker: (section) => { setModelOpen(true); setModelSubmenu(section); },
    openPermissionPicker: () => setPermissionOpen(true),
    openSettings: onOpenSettings,
    openSettingsPage: onOpenSettingsPage,
    updateSessionWorkspace: async (operation) => {
      if (!activeSessionId) throw new Error(tr('desktop_navigation_requires_session', operation.action));
      await bridge.updateSessionWorkspace(activeSessionId, operation);
    },
    resumeSession: (query) => window.dispatchEvent(new CustomEvent(SESSION_PICKER_EVENT, { detail: { query: query ?? '' } })),
    clearSession: (name) => bridge.clearSession(name),
    forceCompact: (instructions) => bridge.forceCompact(instructions),
    copyLastResponse: async () => {
      const item = [...bridge.conversation.items].reverse().find((entry) => (
        entry.type === 'narration' && entry.role === 'assistant' && entry.text.trim().length > 0
      ));
      if (!item || item.type !== 'narration') return false;
      await bridge.copyText(item.text);
      return true;
    },
    reloadPlugins: () => bridge.restartBridge(),
    openTasks: async () => {
      bridge.setRuntimeCenterOverviewOpen(true);
      await bridge.refreshTasks();
    },
    showHelp: () => bridge.emitCommandOutput(renderDesktopSlashHelp(bridge.desktop.slashCommands), false, activeSessionId ?? undefined),
    toggleRemoteControl: async (wanted) => {
      const result = await toggleRemoteForSession(remoteControlApi(), activeSessionId, wanted);
      void refreshRemoteControl();
      return result;
    },
    emit: (output, isError) => bridge.emitCommandOutput(output, isError === true, activeSessionId ?? undefined),
  }), [activeSessionId, bridge, onOpenSettings, onOpenSettingsPage, onSetTheme]);

  const hasMentionTokens = selectedFiles.length > 0 || Boolean(input.current?.querySelector('[data-context-mention]'));
  const argumentHint = useMemo(() => !promptComposing && !hasMentionTokens && !filePicker
    ? slashArgumentHint(text, promptCursorOffset, bridge.desktop.slashCommands)
    : undefined, [text, promptCursorOffset, bridge.desktop.slashCommands, promptComposing, hasMentionTokens, filePicker]);
  const slashMenuOpen = slashQuery !== null && ready && !argumentHint;

  const fileMenuOpen = Boolean(filePicker && ready);

  /**
   * The model control is deliberately NOT gated on `ready`.
   *
   * `ready` is the gate for SENDING, and it also demands a trusted workspace
   * and a CONFIGURED PROVIDER. The model control is how the user reaches those:
   * its rows offer "Connect in Settings" for a provider that has none. Gating
   * it on `ready` made the way out of a state unavailable inside that state —
   * and a turn in flight, or a catalog that has not arrived, are not reasons to
   * refuse it either.
   *
   * What is left is the one refusal that is not a lie: nothing is up to take
   * the change. Before the bootstrap there is no session id, while a session is
   * being opened `useBridge`'s `command()` drops whatever is sent, and a
   * disconnected engine rejects it — a pill that looked live and then lost the
   * choice would be worse than a disabled one. So: enabled exactly when a
   * switch would actually land.
   */
  const modelControlReady = sideChat ? ready : Boolean(bridge.hosted && !bridge.loading && bridge.connected && activeSessionId);
  useEffect(() => {
    if (ready) return;
    setPermissionOpen(false);
  }, [ready]);


  useEffect(() => {
    setSlashResultIndex((index) => reconcileSlashSelectionIndex(
      index,
      slashQuery,
      slashQuery ?? '',
      slashCommands.length,
    ));
  }, [slashCommands.length, slashQuery]);

  useEffect(() => {
    if (!slashMenuOpen) return;
    void bridge.refreshSlashCommands().catch(() => undefined);
  }, [bridge.refreshSlashCommands, slashMenuOpen]);


  useEffect(() => {
    if (!slashMenuOpen) return;
    slashControl.current
      ?.querySelector<HTMLElement>(`[data-slash-index="${slashResultIndex}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [slashMenuOpen, slashResultIndex]);

  useEffect(() => {
    if (!fileMenuOpen || !filePicker || (filePicker.view === 'all' && !filePicker.query.trim())) {
      fileSearchRequest.current += 1;
      setFileSearchStatus('idle');
      setFileResults([]);
      setFileResultsTruncated(false);
      setFileResultIndex(0);
      return;
    }
    const request = ++fileSearchRequest.current;
    setFileSearchStatus('loading');
    setFileResults([]);
    setFileResultsTruncated(false);
    const timer = window.setTimeout(() => {
      void bridge.searchWorkspaceFiles(filePicker.query)
        .then((result) => {
          if (fileSearchRequest.current !== request) return;
          setFileResults([...result.files, ...(result.directories ?? []).map((path) => `${path}/`)]);
          setFileResultsTruncated(result.truncated);
          setFileResultIndex(0);
          setFileSearchStatus('ready');
        })
        .catch(() => {
          if (fileSearchRequest.current !== request) return;
          setFileResults([]);
          setFileResultsTruncated(false);
          setFileResultIndex(0);
          setFileSearchStatus('error');
        });
    }, 90);
    return () => { window.clearTimeout(timer); fileSearchRequest.current += 1; };
  }, [bridge.searchWorkspaceFiles, activeSessionId, fileMenuOpen, filePicker?.query, filePicker?.view]);

  useEffect(() => {
    setFileResultIndex(0);
  }, [filePicker?.query, filePicker?.view]);

  useEffect(() => {
    setFileResultIndex((index) => Math.min(index, Math.max(0, mentionEntries.length - 1)));
  }, [mentionEntries.length]);

  useEffect(() => {
    if (!fileMenuOpen || sideChat) return;
    void Promise.allSettled([
      bridge.refreshSkills?.(), bridge.skillAdmin?.({ action: 'get_catalog' }),
      bridge.pluginAdmin?.({ action: 'get_catalog' }), bridge.refreshSlashCommands(),
    ]);
  }, [fileMenuOpen, activeSessionId, bridge.refreshSkills, bridge.skillAdmin, bridge.pluginAdmin, bridge.refreshSlashCommands]);

  useEffect(() => {
    if (sideChat) return;
    const open = (event: Event) => {
      const mention = (event as CustomEvent<ContextMention>).detail;
      if (mention?.kind === 'skill' || mention?.kind === 'plugin') onOpenSettingsPage(mention.kind === 'skill' ? 'skills' : 'plugins');
      else if (mention?.kind === 'file' || mention?.kind === 'folder') { setPreviewPath(mention.target); setFilePicker(null); setSlashQuery(null); }
    };
    window.addEventListener(OPEN_CONTEXT_MENTION_EVENT, open);
    return () => window.removeEventListener(OPEN_CONTEXT_MENTION_EVENT, open);
  }, [onOpenSettingsPage]);

  useEffect(() => {
    if (!fileMenuOpen) return;
    const pointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !fileControl.current?.contains(event.target) && !fileButton.current?.contains(event.target) && !input.current?.contains(event.target)) {
        mentionDismissed.current = true;
        setFilePicker(null);
      }
    };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      mentionDismissed.current = true;
      setFilePicker(null);
      if (document.activeElement === fileSearchInput.current) input.current?.focus();
    };
    document.addEventListener('pointerdown', pointerDown);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', pointerDown);
      document.removeEventListener('keydown', escape);
    };
  }, [fileMenuOpen]);

  useEffect(() => {
    if (fileMenuOpen && filePicker?.source === 'button') fileSearchInput.current?.focus();
  }, [fileMenuOpen, filePicker?.source]);

  useEffect(() => () => {
    imageDraftGeneration.current += 1;
    if (sideChat) return;
    const previewUrls = new Set(imageAttachmentsRef.current.map((attachment) => attachment.previewUrl));
    for (const draft of draftsBySession.current.values()) {
      for (const attachment of draft.images) previewUrls.add(attachment.previewUrl);
    }
    previewUrls.forEach((previewUrl) => URL.revokeObjectURL(previewUrl));
    draftsBySession.current.clear();
  }, []);


  useEffect(() => {
    if (!slashMenuOpen) return;
    const pointerDown = (event: PointerEvent) => {
      if (
        event.target instanceof Node
        && !slashControl.current?.contains(event.target)
        && !input.current?.contains(event.target)
      ) {
        slashDismissed.current = true;
        setSlashQuery(null);
        activeSlashRange.current = null;
        activeSlashQuery.current = null;
      }
    };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      slashDismissed.current = true;
      setSlashQuery(null);
      activeSlashRange.current = null;
      activeSlashQuery.current = null;
      input.current?.focus();
    };
    document.addEventListener('pointerdown', pointerDown);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', pointerDown);
      document.removeEventListener('keydown', escape);
    };
  }, [slashMenuOpen]);

  const editorSideDraft = useRef('');
  const syncPromptState = () => {
    const editor = input.current;
    if (!editor) return { text: '', files: [] };
    promptHistory.current = null;
    markDraftEdited();
    const snapshot = richPromptSnapshot(editor);
    if (sideChat) {
      const draft = snapshot.files.length ? promptWithFileMentions(snapshot.text, snapshot.files) : snapshot.text;
      editorSideDraft.current = draft;
      sideChat.controller.draft(sideChat.side.id, draft);
      setSendFailure(null);
    }
    setText(snapshot.text);
    setSelectedFiles((current) => (
      current.length === snapshot.files.length && current.every((path, index) => path === snapshot.files[index])
        ? current
        : snapshot.files
    ));
    return snapshot;
  };

  useEffect(() => {
    const updateCursor = () => {
      const editor = input.current;
      const selection = window.getSelection();
      if (!editor || !selection?.focusNode || !editor.contains(selection.focusNode)) return;
      const prefix = document.createRange();
      prefix.selectNodeContents(editor);
      prefix.setEnd(selection.focusNode, selection.focusOffset);
      setPromptCursorOffset(richPromptText(prefix.cloneContents()).length);
    };
    document.addEventListener('selectionchange', updateCursor);
    return () => document.removeEventListener('selectionchange', updateCursor);
  }, []);

  useLayoutEffect(() => {
    imageDraftGeneration.current += 1;
    const editor = input.current;
    if (!editor) return;

    if (sideChat) {
      draftSessionId.current = activeSessionId;
      return;
    }
    const previousSessionId = draftSessionId.current;
    // Keep text drafted during startup when the temporary session becomes real.
    const carryDraft = activeSessionId && !bridge.error
      && (previousSessionId === null || previousSessionId.startsWith('pending-new:'))
      && !activeSessionId.startsWith('pending-new:');
    if (carryDraft) {
      const snapshot = richPromptSnapshot(editor);
      draftsBySession.current.set(activeSessionId, {
        ...snapshot, html: editor.innerHTML, images: [...imageAttachmentsRef.current],
      });
      if (previousSessionId) sessionDraftGenerations.current.set(activeSessionId, draftGenerationFor(previousSessionId));
    }
    if (previousSessionId) {
      const snapshot = richPromptSnapshot(editor);
      const images = imageAttachmentsRef.current;
      if (snapshot.text || snapshot.files.length || images.length) {
        draftsBySession.current.set(previousSessionId, {
          ...snapshot,
          html: editor.innerHTML,
          images: [...images],
        });
      } else {
        draftsBySession.current.delete(previousSessionId);
      }
    }

    promptHistory.current = null;
    draftSessionId.current = activeSessionId;
    const draft = activeSessionId ? draftsBySession.current.get(activeSessionId) : undefined;
    // Adopting the live draft must preserve its nodes and browser selection.
    if (!carryDraft) editor.innerHTML = draft?.html ?? '';
    setText(draft?.text ?? '');
    setSelectedFiles(draft ? [...draft.files] : []);
    const images = draft ? [...draft.images] : [];
    imageAttachmentsRef.current = images;
    setImageAttachments(images);
    setImageNotice(null);
    setSendFailure(null);
    setFilePicker(null);
    setPreviewPath(null);
    mentionDismissed.current = false;
    if (!carryDraft) savedEditorSelection.current = null;
    setSlashQuery(null);
    activeMentionRange.current = null;
    activeSlashRange.current = null;
    activeSlashQuery.current = null;
    slashDismissed.current = false;
    setVisualizationChip(null);
  }, [activeSessionId]);

  // SideChatPanel is keyed by child. Its controller survives panel switches,
  // queue recovery and delayed acknowledgements. Keep live mention nodes intact.
  const child = sideChat?.side;
  useLayoutEffect(() => {
    const editor = input.current;
    if (!child || !editor) return;
    if (editorSideDraft.current !== child.draft) {
      editorSideDraft.current = child.draft;
      editor.textContent = child.draft;
      setText(child.draft);
      setSelectedFiles([]);
      setSlashQuery(null);
      setFilePicker(null);
      savedEditorSelection.current = null;
      promptHistory.current = null;
      if (editingSideRevision.current === child.draftRevision) placeRecalledCaret(editor);
      editingSideRevision.current = null;
    }
  }, [child?.draft]);

  const linkDraft = bridge.linkDraft;
  useEffect(() => {
    if (!linkDraft || linkDraft.sessionId !== activeSessionId || !input.current) return;
    // New-session drafts never replace a user's existing editor content.
    const current = richPromptSnapshot(input.current).text;
    input.current.textContent = current ? `${current}\n${linkDraft.text}` : linkDraft.text;
    syncPromptState();
    bridge.clearLinkDraft();
    input.current.focus();
  }, [linkDraft, activeSessionId]);

  // A widget drafted a follow-up: put the question in the editor (after any
  // text already typed) and attach the widget as this prompt's context.
  const visualizationFollowup = bridge.visualizationFollowup;
  const clearVisualizationFollowup = bridge.clearVisualizationFollowup;
  useEffect(() => {
    const editor = input.current;
    if (!visualizationFollowup || !editor) return;
    clearVisualizationFollowup();
    const current = richPromptSnapshot(editor).text.trimEnd();
    if (!current) editor.textContent = visualizationFollowup.text;
    else editor.append(document.createTextNode(` ${visualizationFollowup.text}`));
    syncPromptState();
    setVisualizationChip({
      id: visualizationFollowup.reference.id,
      revision: visualizationFollowup.reference.revision,
      title: visualizationFollowup.title,
    });
    editor.focus();
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }, [visualizationFollowup, clearVisualizationFollowup]);

  const savePromptSelection = () => {
    const editor = input.current;
    if (!editor) return;
    savedEditorSelection.current = editorSelection(editor);
  };

  const updateActiveCompletions = () => {
    const editor = input.current;
    const selection = window.getSelection();
    if (!editor || !selection?.rangeCount || !editor.contains(selection.focusNode)) return;
    savedEditorSelection.current = selection.getRangeAt(0).cloneRange();

    const node = selection.focusNode;
    const mention = selection.isCollapsed && node?.nodeType === Node.TEXT_NODE
      && !node.parentElement?.closest('[contenteditable="false"]')
      ? activeFileMention(node.nodeValue ?? '', selection.focusOffset)
      : null;
    if (mention && node) {
      if (mentionDismissed.current) return;
      const range = document.createRange();
      range.setStart(node, mention.start);
      range.setEnd(node, mention.end);
      activeMentionRange.current = range;
      setFilePicker((current) => (
        current?.source === 'mention' && current.query === mention.query
          ? current
          : { source: 'mention', query: mention.query, view: current?.source === 'mention' ? current.view : 'all' }
      ));
      setModelOpen(false);
      setModelSubmenu(null);
      setPermissionOpen(false);
      setPreviewPath(null);
      setSlashQuery(null);
      activeSlashRange.current = null;
      activeSlashQuery.current = null;
      return;
    }
    activeMentionRange.current = null;
    mentionDismissed.current = false;
    setFilePicker((current) => current?.source === 'mention' ? null : current);

    const slash = node?.nodeType === Node.TEXT_NODE
      ? activeSlashCommand(node.nodeValue ?? '', selection.focusOffset)
      : null;
    if (slash && node) {
      if (slashDismissed.current) return;
      const range = document.createRange();
      range.setStart(node, slash.start);
      range.setEnd(node, slash.end);
      activeSlashRange.current = range;
      const previousQuery = activeSlashQuery.current;
      activeSlashQuery.current = slash.query;
      setSlashQuery((current) => current === slash.query ? current : slash.query);
      setSlashResultIndex((index) => reconcileSlashSelectionIndex(
        index,
        previousQuery,
        slash.query,
        slashCommands.length,
      ));
      setFilePicker(null);
      setModelOpen(false);
      setModelSubmenu(null);
      setPermissionOpen(false);
      return;
    }
    slashDismissed.current = false;
    activeSlashRange.current = null;
    activeSlashQuery.current = null;
    setSlashQuery(null);
  };

  const insertVoiceTextAtSelection = (transcript: string, selection = dictationInsertionRange.current) => {
    const editor = input.current;
    if (!editor || transcript.length === 0) return;
    const insertion = selection?.cloneRange() ?? savedEditorSelection.current?.cloneRange() ?? editorSelection(editor);
    insertion.deleteContents();
    const node = document.createTextNode(transcript);
    insertion.insertNode(node);
    const caret = document.createRange();
    caret.setStart(node, node.length);
    caret.collapse(true);
    applyEditorSelection(caret);
    savedEditorSelection.current = caret.cloneRange();
    dictationInsertionRange.current = caret.cloneRange();
    syncPromptState();
    updateActiveCompletions();
  };

  const cancelStandardListening = useCallback(() => {
    const run = dictationRun.current;
    if (!run) return;
    dictationRun.current = null;
    standardListeningRef.current = false;
    dictationSessionId.current = null;
    dictationInsertionRange.current = null;
    setVoiceState('idle');
    run.cancel();
  }, []);

  // Revoke the run synchronously, including when a session switches accounts
  // without changing its session ID or the settings revision.
  useLayoutEffect(() => cancelStandardListening, [cancelStandardListening, dictationKey, dictation.issue]);

  const cancelAutoplay = useCallback(async () => {
    autoplaySubscription.current?.();
    autoplaySubscription.current = null;
    const owner = autoplayOwner.current;
    autoplayOwner.current = null;
    if (!audio || !owner) return;
    try { await bridge.audioCancel(); } catch {}
  }, [audio, bridge.audioCancel]);

  const startStandardListening = async () => {
    lastAudioOperation.current = 'recognition';
    if (!canDictate) {
      showBlockedAudio(inputAudioGate);
      return;
    }
    if (!audio || typeof bridge.audioExecute !== 'function') {
      setVoiceState('unsupported');
      setAudioGuidance(audioSetupGuidance('unsupported'));
      return;
    }
    if (dictationRun.current || flowOwnerSessionId.current) {
      setAudioGuidance(audioSetupGuidance('unavailable', 'Another conversation owns the audio session.'));
      return;
    }
    const ownerSessionId = activeAudioSessionId.current;
    if (!ownerSessionId) {
      setAudioGuidance(audioSetupGuidance('unavailable', 'Open a conversation before starting audio.'));
      return;
    }
    const editor = input.current;
    dictationInsertionRange.current = editor ? editorSelection(editor).cloneRange() : savedEditorSelection.current?.cloneRange() ?? null;
    const run = new DictationRun(bridge, ownerSessionId);
    dictationRun.current = run;
    const ownerDraftGeneration = imageDraftGeneration.current;
    dictationSessionId.current = ownerSessionId;
    const reportFailure = (kind: string, message: string) => {
      const guide = audioSetupGuidance(kind, message, 'recognition');
      setAudioGuidance(guide && { ...guide, dictation: {
        key: dictationKey, accountName: guide.quotaOperation ? dictation.accountName() : undefined,
      } });
    };
    standardListeningRef.current = true;
    setVoiceState('listening');
    setAudioGuidance(null);
    setImageNotice(null);
    let preserveFailureState = false;
    try {
      await run.retain();
      if (dictationRun.current !== run) return;
      const response = await bridge.audioExecute({
        type: 'listen',
        language: resolveAudioLanguage(voicePrefs.language, typeof navigator !== 'undefined' ? navigator.language : 'en-US'),
      }, bridge.bootstrap?.settings.voiceRevision ?? 0, undefined, run.lease);
      if (dictationRun.current !== run || ownerSessionId !== activeAudioSessionId.current) return;
      if (response.result.type === 'failed' || response.result.type === 'failed_without_resource') {
        const { kind, message } = response.result.error;
        setVoiceState(voiceStateAfterAudioFailure(kind));
        reportFailure(kind, message);
        preserveFailureState = true;
        return;
      }
      if (response.result.type === 'transcript') {
        const transcript = response.result.text.trim();
        if (transcript && ownerSessionId === draftSessionId.current) {
          const selection = ownerDraftGeneration === imageDraftGeneration.current ? dictationInsertionRange.current : null;
          if (selection) insertVoiceTextAtSelection(transcript, selection);
          else {
            const editor = input.current;
            if (editor) {
              const end = document.createRange(); end.selectNodeContents(editor); end.collapse(false);
              insertVoiceTextAtSelection(transcript, end);
            }
          }
        } else if (transcript && ownerSessionId) {
          const draft = draftsBySession.current.get(ownerSessionId);
          const editor = document.createElement('div');
          editor.innerHTML = draft?.html ?? '';
          if (editor.textContent) editor.append(document.createTextNode(' '));
          editor.append(document.createTextNode(transcript));
          draftsBySession.current.set(ownerSessionId, { ...richPromptSnapshot(editor), html: editor.innerHTML, images: draft?.images ?? [] });
          bumpDraftGeneration(ownerSessionId);
        }
      }
    } catch (cause) {
      if (dictationRun.current === run) reportFailure('unavailable', cause instanceof Error ? cause.message : '');
    } finally {
      if (dictationRun.current === run) {
        dictationRun.current = null;
        standardListeningRef.current = false;
        dictationSessionId.current = null;
        dictationInsertionRange.current = null;
        if (!preserveFailureState) setVoiceState('idle');
      }
      run.release();
    }
  };

  const finishStandardListening = async () => {
    const run = dictationRun.current;
    if (!run) return;
    try {
      await bridge.audioFinishListen(run.lease);
    } catch (cause) {
      if (dictationRun.current === run) setAudioGuidance(audioSetupGuidance('unavailable', cause instanceof Error ? cause.message : '', 'recognition'));
    }
  };

  const stopFlowMode = useCallback(async (prompt: 'cancel' | 'detach' = 'cancel') => {
    const generation = ++flowStartGeneration.current;
    if (closingAudio.current) return;
    closingAudio.current = true;
    const ownerMode = flowOwnerMode.current;
    const ownerSessionId = flowOwnerSessionId.current;
    const lease = standardFlow.current;
    try {
      if (ownerMode === 'realtime') await bridge.audioRealtimeCommand('stop');
      else if (ownerMode === 'standard' && lease?.retained) {
        if (flowControllerRef.current && !await flowControllerRef.current.stop(prompt)) return;
        await lease.release();
      }
      if (flowOwnerSessionId.current === ownerSessionId && standardFlow.current === lease) {
        flowOwnerSessionId.current = null;
        flowOwnerMode.current = null;
        realtimeSelection.current = undefined;
        realtimeRequestId.current = undefined;
        standardFlow.current = null;
        if (recordingReview.current?.pending) recordingReview.current = undefined;
        setFlowMode(false);
        return generation;
      }
    } catch {
      // Retain the UI owner so another call cannot start on a missing close acknowledgement.
      if (!voicePrefsRef.current.blocked) setAudioGuidance(audioSetupGuidance('unavailable', tr('bots_input_stop')));
    } finally { closingAudio.current = false; }
  }, [bridge.audioRealtimeCommand, recordingReview]);

  const startFlowMode = useCallback(async (recording?: RecordedTurn) => {
    const sessionId = activeAudioSessionId.current;
    if (!sessionId || closingAudio.current || document.hidden) return;
    if (botSpeaking || flowOwnerSessionId.current || standardListeningRef.current || autoplayOwner.current) {
      setAudioGuidance(audioSetupGuidance('unavailable', 'Another conversation owns the audio session.'));
      return;
    }
    const generation = ++flowStartGeneration.current;
    const realtime = !!recording?.chatVoice || voicePrefsRef.current.configuration.conversation.mode === 'realtime';
    if (recording && (!realtime || recording.sessionId !== sessionId)) return;
    const leaseId = crypto.randomUUID();
    const lease = {
      owner: { sessionId, leaseId }, revision: voicePrefsRef.current.revision, retained: false,
      operation: { kind: 'recognition' as const, selectionKey: voicePrefsRef.current.selectionKeys.recognition },
      release: () => bridge.audioRetainFlow(sessionId, leaseId, false),
    };
    flowOwnerSessionId.current = sessionId;
    flowQuotaConfirmed.current = false;
    flowOwnerMode.current = realtime ? 'realtime' : 'standard';
    flowDuplex.current = !recording && realtime && voicePrefsRef.current.configuration.conversation.interaction === 'interruptible';
    standardFlow.current = realtime ? null : lease;
    lastAudioOperation.current = 'recognition';
    realtimeRequestId.current = realtime ? leaseId : undefined;
    realtimeSelection.current = realtime && !recording
      ? { key: voicePrefsRef.current.selectionKeys.realtime, revision: lease.revision } : undefined;
    setRecordedTurn(!!recording);
    setFlowMode(true);
    try {
      if (realtime) await bridge.audioRealtimeCommand(recording ?? 'start', leaseId);
      else {
        await bridge.audioRetainFlow(sessionId, leaseId, true);
        if (flowStartGeneration.current !== generation || standardFlow.current !== lease) {
          // Stop or unmount revoked this start before the host acknowledged it.
          await lease.release();
          return;
        }
        lease.retained = true;
        if (document.hidden || activeAudioSessionId.current !== sessionId || voicePrefsRef.current.revision !== lease.revision) {
          await stopFlowMode('detach');
          return;
        }
        await flowControllerRef.current?.start();
      }
    } catch (error) {
      // Realtime admission and wire failures share one request-scoped state.
      // Replaying the rejected promise here could label a later account.
      if (!realtime && flowStartGeneration.current === generation) {
        if (!lease.retained) { flowOwnerSessionId.current = null; flowOwnerMode.current = null; standardFlow.current = null; setFlowMode(false); }
        setAudioGuidance(audioSetupGuidance('unavailable', error instanceof Error ? error.message : ''));
      }
    }
  }, [bridge.audioRealtimeCommand, bridge.audioRetainFlow, stopFlowMode]);

  const retryFlowMode = async () => {
    const sessionId = flowOwnerSessionId.current;
    if (recordedTurn || closingAudio.current || !sessionId || sessionId !== activeAudioSessionId.current) return;
    const { revision, selectionKeys: previousSelection } = voicePrefsRef.current;
    if (!canStartAudio(conversationAudioGate)) {
      showBlockedAudio(conversationAudioGate);
      return;
    }
    setAudioGuidance(null);
    // Resolve the saved route only after the old owner has confirmed close.
    // Another Stop, navigation or a settings edit revokes this gesture.
    const generation = await stopFlowMode();
    if (generation !== flowStartGeneration.current || flowOwnerSessionId.current || document.hidden ||
        sessionId !== activeAudioSessionId.current || voicePrefsRef.current.revision !== revision ||
        voicePrefsRef.current.blocked || previousSelection.recognition !== voicePrefsRef.current.selectionKeys.recognition ||
        previousSelection.speech !== voicePrefsRef.current.selectionKeys.speech ||
        previousSelection.realtime !== voicePrefsRef.current.selectionKeys.realtime) return;
    await startFlowMode();
  };

  useEffect(() => {
    if (!audio) {
      flowControllerRef.current = null;
      setVoiceState('unsupported');
      setFlowState({
        ...DEFAULT_VOICE_FLOW_STATE,
        phase: 'configurationRequired',
        detail: tr('desktop_chat_native_audio_unavailable'),
      });
      return;
    }
    const flowLease = () => standardFlow.current?.retained ? standardFlow.current.owner : undefined;
    const ownsFlow = (owner: NonNullable<ReturnType<typeof flowLease>>, operation = standardFlow.current?.operation) => {
      const lease = standardFlow.current;
      const current = voicePrefsRef.current;
      return lease?.owner === owner && lease.retained && !closingAudio.current && !document.hidden &&
        activeAudioSessionId.current === owner.sessionId && current.revision === lease.revision && !current.blocked &&
        operation === lease.operation && current.matches(operation);
    };
    const controller = new VoiceFlowController({
      audio: {
        execute: async (operation, revision, localSpeechOnly, observe) => {
          const owner = flowLease();
          const lease = standardFlow.current;
          if (!owner || !lease || !ownsFlow(owner) || revision !== lease.revision) throw new Error('The audio flow owner is unavailable.');
          const kind = operation.type === 'listen' ? 'recognition' : 'speech';
          const run: FlowOperation = { kind, selectionKey: voicePrefsRef.current.selectionKeys[kind] };
          lease.operation = run;
          lastAudioOperation.current = kind;
          const flowStreamID = observe ? crypto.randomUUID() : undefined;
          let receivedInput = false;
          const off = operation.type === 'listen' ? audio.onEvent((event) => {
            if (!ownsFlow(owner, run)) return;
            // The host sends UI levels only to the window that owns them.
            if (event.type === 'input_level' && event.owner.kind === 'ui') {
              if (!receivedInput) controller.noteCaptureStarted();
              receivedInput = true;
              if (event.level >= 0.015) controller.noteInputActivity();
            }
            if (receivedInput && event.type === 'owner_changed' && !event.owner) controller.noteCaptureEnded();
            if (observe && event.type === 'recognition_state' && event.progress.flowStreamID === flowStreamID && event.progress.sequence !== undefined) {
              observe({ sequence: event.progress.sequence, text: event.progress.text, isFinal: event.progress.isFinal });
            }
          }) : undefined;
          try {
            const response = await bridge.audioExecute(operation, revision, undefined,
              operation.type === 'listen' ? { ...owner, agentFlow: true, flowStreamID }
                : { ...owner, agentFlow: true, ...(localSpeechOnly ? { localSpeechOnly: true } : {}) });
            if (!ownsFlow(owner, run)) throw new Error('The audio flow owner changed.');
            return response;
          } finally { off?.(); }
        },
        cancel: async () => { const owner = flowLease(); if (owner) await bridge.audioCancel(owner); },
        finishListen: async () => { const owner = flowLease(); if (owner) await bridge.audioFinishListen(owner); },
      },
      bridge: {
        sendTrackedPrompt: (text, images, imageNames, filePaths, options) => {
          const owner = flowLease();
          return owner && ownsFlow(owner) ? bridge.sendTrackedPrompt(text, images, imageNames, filePaths,
            { ...options, sessionId: owner.sessionId, flowLeaseId: owner.leaseId }) : null;
        },
        subscribeTrackedSpeech: bridge.subscribeTrackedSpeech,
        cancelTrackedPrompt: bridge.cancelTrackedPrompt,
      },
      getPreferences: () => voicePrefsRef.current,
      timers: {
        setTimeout: (callback, delayMs) => window.setTimeout(callback, delayMs),
        clearTimeout: (handle) => window.clearTimeout(handle as number),
      },
      onStateChange: (state) => {
        const owner = flowLease();
        if (owner && !closingAudio.current && !ownsFlow(owner)) return;
        setFlowState(state);
        if (state.phase === 'failed' || state.phase === 'configurationRequired') {
          if (!voicePrefsRef.current.blocked) setAudioGuidance(audioSetupGuidance('unavailable', state.detail, state.failedOperation));
        }
      },
    });
    flowControllerRef.current = controller;
    setFlowState(controller.getState());
    return () => {
      if (flowControllerRef.current === controller) flowControllerRef.current = null;
      controller.dispose('detach');
    };
  }, [audio, botSpeaking, bridge.audioCancel, bridge.audioExecute, bridge.audioFinishListen, bridge.cancelTrackedPrompt, bridge.sendTrackedPrompt, bridge.subscribeTrackedSpeech]);

  // The composer can render its new lease before the parent bridge renders
  // the new request. Never attach the previous terminal state to this lease.
  const realtimeState: typeof bridge.audioRealtimeState = realtimeRequestId.current && bridge.audioRealtimeState?.requestId !== realtimeRequestId.current
    ? { phase: 'checking' as const, detail: '', generation: 0 }
    : bridge.audioRealtimeState;
  const realtimeGuidance = useMemo(() => realtimeState?.phase === 'failed' || realtimeState?.phase === 'configurationRequired'
    ? realtimeAudioGuidance(realtimeState.detail) : null, [realtimeState?.phase, realtimeState?.detail]);
  useLayoutEffect(() => {
    const review = recordingReview.current;
    if (review?.pending && realtimeState.sessionId === activeSessionId && realtimeState.rejectedReviewId === review.pending) {
      // Admission failed before sending. Require explicit review of a refreshed recipient.
      recordingReview.current = { ...review, recipient: '', pending: undefined };
      void bridge.audioRequest({ type: 'get_snapshot' });
    }
    if (realtimeState?.sessionId && realtimeState.sessionId !== activeSessionId) return;
    const owner = realtimeSelection.current;
    if (owner && (owner.key !== voicePrefsRef.current.selectionKeys.realtime || owner.revision !== voicePrefsRef.current.revision)) return;
    if (flowMode && flowOwnerMode.current === 'realtime' && realtimeGuidance && !flowQuotaConfirmed.current &&
        !closingAudio.current && !voicePrefsRef.current.blocked) setAudioGuidance(realtimeGuidance);
  }, [flowMode, activeSessionId, recordingReview, bridge.audioRequest, realtimeState?.sessionId, realtimeState?.rejectedReviewId, realtimeGuidance]);

  useEffect(() => {
    if (!audio) {
      setVoiceState('unsupported');
      return;
    }
    return undefined;
  }, [audio]);

  // The conversation is shown and controlled above every app, by a window of the host.
  const voiceOverlay = typeof window === 'undefined' ? undefined : window.lingxi?.voiceOverlay;
  const isRealtime = flowOwnerMode.current === 'realtime';
  const selectionChanged = standardFlow.current ? !voice.matches(standardFlow.current.operation)
    : realtimeSelection.current !== undefined && realtimeSelection.current.key !== selectionKeys.realtime;
  const overlayQuota = !recordedTurn && conversationAudioGate.quotaOperation;
  const overlayState = isRealtime
    ? (realtimeState.phase === 'checking' ? { ...realtimeState, detail: tr('desktop_flow_checking_detail') }
      : realtimeGuidance ? { ...realtimeState, detail: tr(realtimeGuidance.descriptionKey) } : realtimeState)
    : flowState;
  const ownerRevision = standardFlow.current?.revision ?? realtimeSelection.current?.revision;
  const routeEdited = ownerRevision !== undefined && ownerRevision !== flowPreferences.revision;
  // A failed operation is already stopped. Preserve its explicit Retry action
  // across settings edits, without attributing the old error to the new route.
  // After confirmation, the directory owns this operation's quota notice.
  // If it recovers before stop completes, do not fall back to the stored
  // wire failure, even if the device subsequently rejects the close.
  const recoveredQuota = flowQuotaConfirmed.current && !overlayQuota;
  const retryAfterEdit = routeEdited && (overlayState.phase === 'failed' || overlayState.phase === 'configurationRequired');
  const failedQuota = overlayState.phase === 'failed' && !audioGuidance?.gateKey && audioGuidance?.quotaOperation;
  const quotaDetail = overlayQuota || (!retryAfterEdit && failedQuota);
  // Only expose the display name to the always-on-top window, never the workspace path.
  const boundSession = bridge.activeSession?.sessionId === flowOwnerSessionId.current ? bridge.activeSession : undefined;
  const boundTitle = boundSession && bridge.bootstrap?.projectCatalogs?.[boundSession.projectPath ?? '']?.sessions
    .find(session => session.uuid === boundSession.sessionId)?.title?.trim();
  const boundProject = boundSession?.projectId !== undefined ? boundSession.projectId
    : boundSession && bridge.bootstrap?.conversationSpaces.sessions.find(entry =>
      entry.sessionId === boundSession.sessionId && entry.projectPath === boundSession.projectPath)?.projectId;
  const ownerLabel = boundSession ? flowOwnerLabel(bot?.name || basename(boundProject ?? undefined),
    boundTitle || boundSession.sessionId.slice(0, 8)) : undefined;
  const flowView = flowMode && !(recoveredQuota && closingAudio.current) && activeSessionId === flowOwnerSessionId.current && (!selectionChanged || retryAfterEdit || overlayQuota)
    ? JSON.stringify({ ownerLabel, ...voiceOverlayView({
      state: quotaDetail ? { phase: 'failed', generation: overlayState.generation, detail: voice.quotaDetail(quotaDetail) }
        : retryAfterEdit || recoveredQuota ? { phase: 'failed', generation: overlayState.generation, detail: tr('audio_guide_retry_detail') }
        : overlayState,
      duplex: flowDuplex.current,
      realtimeTurnBased: isRealtime,
      recordedTurn,
    }) }) : null;
  const pressOverlay = useRef<(action: VoiceOverlayAction) => void>(() => {});
  pressOverlay.current = action => {
    if (flowOwnerSessionId.current !== activeAudioSessionId.current) return;
    // A second Close revokes a Retry still awaiting the old owner's release.
    if (action === 'close') { void stopFlowMode(); return; }
    if (closingAudio.current) return;
    if (action === 'retry') { void retryFlowMode(); return; }
    const realtime = flowOwnerMode.current === 'realtime';
    const phase = realtime ? realtimeState.phase : flowState.phase;
    if (phase === 'paused' || phase === 'failed' || phase === 'configurationRequired') void retryFlowMode();
    else if (!realtime) void flowControllerRef.current?.orb();
    else if (phase === 'listening') void bridge.audioRealtimeCommand('commit').catch(() => undefined);
  };
  useEffect(() => {
    if (!flowMode || !voiceOverlay) return;
    const off = voiceOverlay.onAction(action => pressOverlay.current(action));
    return () => { off(); voiceOverlay.update(null); };
  }, [flowMode, voiceOverlay]);
  useLayoutEffect(() => {
    if (!flowMode || !voiceOverlay) return;
    const view = flowView && JSON.parse(flowView) as VoiceOverlayView;
    voiceOverlay.update(view ? (overlayQuota ? { ...view, orbEnabled: false, retryVisible: false } : view) : null);
  }, [flowMode, flowView, overlayQuota, voiceOverlay]);

  // The same owner spans startup, capture, speech and the relisten delay.
  // Keep a failed panel available for explicit Retry after editing settings.
  useLayoutEffect(() => {
    if (!standardFlow.current && !realtimeSelection.current) return;
    if (flowPreferences.blocked) flowQuotaConfirmed.current = true;
    if (flowOwnerSessionId.current !== activeSessionId || flowPreferences.blocked ||
        (!retryAfterEdit && (selectionChanged || routeEdited))) {
      void stopFlowMode('detach');
    }
  }, [activeSessionId, routeEdited, retryAfterEdit, selectionChanged, flowPreferences.blocked, stopFlowMode]);

  const previousAudioSessionId = useRef(activeSessionId);
  useEffect(() => {
    if (previousAudioSessionId.current === activeSessionId) return;
    if (closingAudio.current) flowStartGeneration.current += 1;
    previousAudioSessionId.current = activeSessionId;
    setVoiceState(standardListeningRef.current && dictationSessionId.current === activeSessionId ? 'listening' : 'idle');
    setFlowMode(activeSessionId !== null && flowOwnerSessionId.current === activeSessionId);
  }, [activeSessionId]);

  useEffect(() => {
    const handleHidden = () => {
      if (!document.hidden) return;
      recordingReview.current = undefined;
      if (standardListeningRef.current) void cancelStandardListening();
      void cancelAutoplay();
      if (flowOwnerSessionId.current) void stopFlowMode('detach');
    };
    document.addEventListener('visibilitychange', handleHidden);
    return () => document.removeEventListener('visibilitychange', handleHidden);
  }, [cancelAutoplay, cancelStandardListening, stopFlowMode, recordingReview]);

  useEffect(() => () => {
    flowStartGeneration.current += 1;
    if (standardListeningRef.current) void cancelStandardListening();
    void cancelAutoplay();
    flowControllerRef.current?.dispose('detach');
    const lease = standardFlow.current;
    standardFlow.current = null;
    if (lease?.retained) void lease.release().catch(() => undefined);
  }, [cancelAutoplay, cancelStandardListening]);

  const stopVoice = () => {
    if (flowModeRef.current) {
      void stopFlowMode();
      return;
    }
    if (standardListeningRef.current) {
      void finishStandardListening();
      return;
    }
    setVoiceState('idle');
  };

  const toggleStandardVoice = () => {
    if (flowModeRef.current) {
      void stopFlowMode();
      return;
    }
    if (standardListeningRef.current && dictationSessionId.current !== activeAudioSessionId.current) {
      setAudioGuidance(audioSetupGuidance('unavailable', 'Another conversation owns the audio session.'));
      return;
    }
    if (standardListeningRef.current) {
      void finishStandardListening();
      return;
    }
    void startStandardListening();
  };

  const toggleFlowMode = () => {
    if (flowModeRef.current) {
      void stopFlowMode();
      return;
    }
    if (!canStartAudio(conversationAudioGate)) {
      showBlockedAudio(conversationAudioGate);
      return;
    }
    setAudioGuidance(null);
    void startFlowMode();
  };

  const addImageFiles = async (files: File[]) => {
    if (!ready) return;
    const ownerSessionId = activeSessionId;
    const ownerGeneration = imageDraftGeneration.current;
    const ownsDraft = () => ownerSessionId === draftSessionId.current
      && ownerGeneration === imageDraftGeneration.current;
    const remaining = MAX_IMAGE_ATTACHMENTS - imageAttachments.length;
    if (remaining <= 0) {
      setImageNotice(tr('desktop_chat_image_limit', MAX_IMAGE_ATTACHMENTS));
      return;
    }
    const candidates = files.slice(0, remaining);
    if (candidates.length) markDraftEdited();
    const results = await Promise.all(candidates.map(async (file) => {
      try {
        const attachment = await imageFileToAttachment(file);
        // Child drafts and slash recovery outlive the mounted editor.
        if (sideChat && attachment.previewUrl.startsWith('blob:')) {
          URL.revokeObjectURL(attachment.previewUrl);
          attachment.previewUrl = `data:${attachment.media_type};base64,${attachment.base64}`;
        }
        return { attachment };
      } catch (error) {
        return { error: error instanceof Error ? error.message : tr('desktop_chat_image_read_failed') };
      }
    }));
    const attachments = results.flatMap((result) => result.attachment ? [result.attachment] : []);
    if (!ownsDraft()) {
      attachments.forEach((attachment) => URL.revokeObjectURL(attachment.previewUrl));
      return;
    }
    const firstError = results.find((result) => result.error)?.error;
    if (files.length > candidates.length) {
      setImageNotice(tr('desktop_chat_image_limit', MAX_IMAGE_ATTACHMENTS));
    } else if (firstError) {
      setImageNotice(firstError);
    } else if (attachments.length > 0) {
      setImageNotice(null);
    }
    if (!attachments.length) return;
    setImageAttachments((current) => {
      if (!ownsDraft()) {
        attachments.forEach((attachment) => URL.revokeObjectURL(attachment.previewUrl));
        return current;
      }
      const available = Math.max(0, MAX_IMAGE_ATTACHMENTS - current.length);
      const accepted = attachments.slice(0, available);
      attachments.slice(available).forEach((attachment) => URL.revokeObjectURL(attachment.previewUrl));
      return [...current, ...accepted];
    });
  };

  const addFiles = async (files: File[]) => {
    if (!ready) return;
    const ownerSessionId = activeSessionId;
    const ownerGeneration = imageDraftGeneration.current;
    const images: File[] = [];
    let notice: string | null = null;
    for (const file of files) {
      if (/^image\/(png|jpeg|gif|webp)$/.test(file.type) || /\.(png|jpe?g|gif|webp)$/i.test(file.name)) {
        images.push(file);
        continue;
      }
      try {
        const path = window.lingxi?.getPathForFile(file);
        if (!path) throw new Error(tr('desktop_chat_file_path_failed', file.name));
        chooseFile(path, true);
      } catch (error) {
        notice = error instanceof Error ? error.message : tr('desktop_chat_file_add_failed', file.name);
      }
    }
    if (images.length) {
      setImageReads(count => count + 1);
      try { await addImageFiles(images); }
      finally { setImageReads(count => count - 1); }
    }
    if (ownerSessionId !== draftSessionId.current || ownerGeneration !== imageDraftGeneration.current) return;
    if (notice || !images.length) setImageNotice(notice);
  };

  const removeImage = (id: string) => {
    markDraftEdited();
    setImageAttachments((current) => {
      const removed = current.find((attachment) => attachment.id === id);
      if (removed) URL.revokeObjectURL(removed.previewUrl);
      return current.filter((attachment) => attachment.id !== id);
    });
  };

  const clearComposer = (sessionId = draftSessionId.current, submittedImageIds?: readonly string[]) => {
    const draft = sessionId ? draftsBySession.current.get(sessionId) : undefined;
    if (sessionId) draftsBySession.current.delete(sessionId);
    if (sessionId !== draftSessionId.current) {
      draft?.images.forEach((attachment) => URL.revokeObjectURL(attachment.previewUrl));
      return;
    }
    imageDraftGeneration.current += 1;
    composerDraftRevision.current += 1;
    promptHistory.current = null;
    input.current?.replaceChildren();
    savedEditorSelection.current = null;
    activeMentionRange.current = null;
    setText('');
    setSelectedFiles([]);
    setImageAttachments((current) => {
      const removed = submittedImageIds ? new Set(submittedImageIds) : null;
      current.filter((attachment) => !removed || removed.has(attachment.id))
        .forEach((attachment) => URL.revokeObjectURL(attachment.previewUrl));
      return removed ? current.filter((attachment) => !removed.has(attachment.id)) : [];
    });
    setImageNotice(null);
    setFilePicker(null);
    setSlashQuery(null);
    setVisualizationChip(null);
    activeSlashRange.current = null;
    activeSlashQuery.current = null;
    slashDismissed.current = false;
  };

  // The native child admits one prompt at a time, but the editor may
  // already accept more text while an earlier prompt awaits its ACK.
  const canSubmit = imageReads === 0 && (ready || Boolean(child?.queued.length && !child.closing && !child.restoring));
  // The retained Agent conversation owns the microphone. Typed follow-ups go
  // through the same queue, without starting a competing autoplay operation.
  const canTypeDuringFlow = !!bridge.bootstrap?.settings.voiceFlowUseNow && !bot && !sideChat
    && standardFlow.current?.retained === true && standardFlow.current.owner.sessionId === activeSessionId
    && !closingAudio.current && !visualizationChip && !imageAttachments.length;
  const sideCreationPending = useRef(false);
  const notifySendFailure = (message = tr('remote_send_failed'), sessionId = draftSessionId.current) => {
    if (sessionId === draftSessionId.current) setSendFailure({ sessionId, message });
  };
  const submit = async () => {
    const snapshot = input.current ? richPromptSnapshot(input.current) : { text, files: selectedFiles };
    const value = promptWithFileMentions(snapshot.text, snapshot.files);
    if (!canSubmit || (flowModeRef.current && (!canTypeDuringFlow || closingAudio.current
        || standardFlow.current?.owner.sessionId !== draftSessionId.current))) return;
    setSendFailure(null);
    if (!value) {
      if (imageAttachments.length) notifySendFailure('请先输入问题，再发送图片。');
      return;
    }
    let slashCommand = snapshot.files.length === 0 ? snapshot.text.trim() : '';
    const sideInput = sideCreationInput(snapshot.text, snapshot.files);
    const sideRequest = sideChat ? snapshot.text : onCreateSide && sideInput;
    if (sideRequest && requiresMainChat(sideRequest)) {
      notifySendFailure(tr('desktop_chat_side_main_required'));
      return;
    }
    if (onCreateSide && sideInput !== null) {
      if (sideCreationPending.current) return;
      if (imageAttachments.length) { notifySendFailure(tr('desktop_chat_side_chat_images')); return; }
      sideCreationPending.current = true;
      const originalHtml = input.current?.innerHTML;
      const submittedSessionId = draftSessionId.current;
      const submittedRevision = composerDraftRevision.current;
      try {
        await onCreateSide(sideInput);
        if (draftSessionId.current === submittedSessionId && composerDraftRevision.current === submittedRevision && input.current?.innerHTML === originalHtml) clearComposer();
      } catch (error) { notifySendFailure(error instanceof Error ? error.message : String(error), submittedSessionId); }
      finally { sideCreationPending.current = false; }
      return;
    }
    const isSlashCommand = /^\/[^\s/]+(?:\s|$)/.test(slashCommand);
    const isGoalClear = isGoalClearCommand(slashCommand) && !desktopCommandIsShadowed(slashCommand, bridge.desktop.slashCommands);
    const canRunDuringTurn = bridge.running && isSlashCommand && !sideChat && (isGoalClear || isSideQuestionCommand(slashCommand, bridge.desktop.slashCommands));
    if (bridge.running && isSlashCommand && !canRunDuringTurn) {
      notifySendFailure(tr('desktop_chat_slash_wait'));
      return;
    }
    if (bridge.running && imageAttachments.length && !isSlashCommand) {
      notifySendFailure(tr('desktop_chat_pending_images'));
      return;
    }
    // Only the child can admit commands here. Never fall through to the
    // parent session's local command dispatcher or tracked prompt transport.
    if (sideChat) {
      const { controller, side } = sideChat;
      const local = /^\/(model|effort|permissions|allowed-tools)(?:\s+([\s\S]+))?$/.exec(slashCommand);
      try {
        if (!local) {
          await controller.sendPrompt({ ...side, draft: snapshot.files.length ? value : snapshot.text, images: imageAttachments });
          return;
        }
        const [, name, arg] = local;
        if (!arg) {
          if (name === 'model' || name === 'effort') {
            setModelOpen(true);
            setModelSubmenu(name);
          } else setPermissionOpen(true);
          controller.draft(side.id, '');
          return;
        }
        const mode = isPermissionModeId(arg) ? arg : null;
        const selection = ['auto', 'unset'].includes(arg) ? { type: 'automatic' } : { type: 'level', id: arg };
        const command = name === 'model' ? { type: 'set_model', model: arg }
          : name === 'effort' ? { type: 'set_reasoning_selection', selection }
          : mode ? { type: 'set_permission_mode', mode } : null;
        if (!command) { setPermissionOpen(true); return; }
        await controller.submit(side, command, side.draft);
      } catch (error) { notifySendFailure(error instanceof Error ? error.message : String(error)); }
      return;
    }
    if (isSlashCommand && unavailableFusionCommand(slashCommand)) {
      notifySendFailure(tr('desktop_chat_command_unavailable'));
      return;
    }
    if (isSlashCommand && FUSION_AVAILABLE) {
      try {
        const invocation = fusionInvocation(slashCommand);
        if (invocation && !invocation.strategy) {
          if (selectedFusion) slashCommand = chooseFusionStrategy(slashCommand, selectedFusion);
          else if (!parseFusionCatalog(bridge.fusionCatalogEvent?.catalog_json).default_strategy) {
            notifySendFailure(tr('desktop_chat_select_fusion'));
            return;
          }
        }
      } catch (cause) {
        notifySendFailure(cause instanceof Error ? cause.message : tr('desktop_chat_fusion_read_failed'));
        return;
      }
    }
    if (voiceState === 'listening') stopVoice();
    const images: ImageRefDto[] = imageAttachments.map(({ media_type, base64 }) => ({ media_type, base64 }));
    if (isSlashCommand) {
      const resolved = resolveDesktopCommand(slashCommand, ALL_DESKTOP_COMMANDS);
      if (resolved && !desktopCommandIsShadowed(slashCommand, bridge.desktop.slashCommands)) {
        if (images.length) {
          notifySendFailure('桌面本地命令不支持图片附件，请移除图片后重试。');
          return;
        }
        const submittedSessionId = activeSessionId;
        clearComposer();
        try {
          await bridge.beginLocalCommand(slashCommand);
          if (submittedSessionId !== draftSessionId.current) return;
          await resolved.command.run(resolved.args, commandContext);
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : String(cause);
          if (submittedSessionId) bridge.emitCommandOutput(message, true, submittedSessionId);
          else notifySendFailure(message);
        }
        return;
      }
      const submittingSessionId = draftSessionId.current;
      const submittedRevision = composerDraftRevision.current;
      const submitted: ComposerSubmissionSnapshot = {
        sessionId: submittingSessionId,
        generation: imageDraftGeneration.current,
        html: input.current?.innerHTML,
        text: snapshot.text,
        files: [...snapshot.files],
        imageIds: imageAttachments.map((attachment) => attachment.id),
      };
      const recoverySnapshot: SlashDraftRecoverySnapshot = { ...submitted, images: [...imageAttachmentsRef.current] };
      let clearOwner: { sessionId: string; draftGeneration: number } | null = null;
      let terminalErrorSeen = false;
      const restoreOnTerminalError = (terminal: SlashCommandTerminalResult) => {
        if (!terminal.isError) return;
        terminalErrorSeen = true;
        if (!clearOwner) return;
        const latest = draftSessionId.current === submitted.sessionId && input.current
          ? richPromptSnapshot(input.current)
          : { text: '', files: [] };
        const restored = restoreSlashDraftAfterTerminalError(recoverySnapshot, clearOwner, terminal, {
          activeSessionId: draftSessionId.current,
          draftGeneration: draftGenerationFor(submitted.sessionId),
          savedDraftExists: submitted.sessionId ? draftsBySession.current.has(submitted.sessionId) : false,
          text: latest.text,
          files: latest.files,
          images: imageAttachmentsRef.current,
        });
        if (!restored || !submitted.sessionId) return;
        if (restored.kind === 'saved') {
          draftsBySession.current.set(submitted.sessionId, {
            text: restored.text, files: restored.files, html: restored.html ?? '', images: restored.images,
          });
          bumpDraftGeneration(submitted.sessionId);
          return;
        }
        if (input.current) input.current.innerHTML = restored.html ?? restored.text;
        setText(restored.text);
        setSelectedFiles(restored.files);
        imageAttachmentsRef.current = restored.images;
        setImageAttachments(restored.images);
        composerDraftRevision.current += 1;
        bumpDraftGeneration(submitted.sessionId);
        imageDraftGeneration.current += 1;
        notifySendFailure(undefined, submitted.sessionId);
      };
      const ownsVisibleDraft = () => draftSessionId.current === submitted.sessionId
        && imageDraftGeneration.current === submitted.generation
        && composerDraftRevision.current === submittedRevision;
      try {
        const accepted = await bridge.runSlashCommand(slashCommand, images, restoreOnTerminalError);
        if (!accepted) {
          notifySendFailure(undefined, submitted.sessionId);
          return;
        }
        if (terminalErrorSeen) {
          notifySendFailure(undefined, submitted.sessionId);
          return;
        }
        if (ownsVisibleDraft()) {
          const latest = input.current ? richPromptSnapshot(input.current) : { text, files: selectedFiles };
          if (matchesComposerSubmission(submitted, {
            ...latest,
            html: input.current?.innerHTML,
            images: imageAttachmentsRef.current,
          })) {
            clearComposer(submittingSessionId, submitted.imageIds);
            if (submittingSessionId) clearOwner = { sessionId: submittingSessionId, draftGeneration: draftGenerationFor(submittingSessionId) };
          }
        } else if (submittingSessionId !== draftSessionId.current && submittingSessionId) {
          const saved = draftsBySession.current.get(submittingSessionId);
          if (saved && matchesComposerSubmission(submitted, saved)) {
            clearComposer(submittingSessionId, submitted.imageIds);
            clearOwner = { sessionId: submittingSessionId, draftGeneration: draftGenerationFor(submittingSessionId) };
          }
        }
      } catch {
        notifySendFailure(undefined, submitted.sessionId);
      }
      return;
    }
    const submittingSessionId = draftSessionId.current;
    const submittedDraft: ComposerDraft = {
      ...snapshot, html: input.current?.innerHTML ?? '', images: [...imageAttachments],
    };
    const submittedHistory = promptHistory.current;
    let clearedGeneration: number | undefined;
    let submittedAutoplaySubscription: (() => void) | null = null;
    let submittedAutoplayOwner: NativeAudioOwner | null = null;
    try {
      const supportsTrackedSend = typeof bridge.sendTrackedPrompt === 'function';
      // Start retiring old playback before dispatch, but register this turn's
      // listener without awaiting native cleanup: a fast reply can end meanwhile.
      const previousAutoplayStopped = !flowModeRef.current && voicePrefs.autoPlayReplies && audio && supportsTrackedSend
        ? cancelAutoplay() : Promise.resolve();
      // A failed or paused Flow can still hold the microphone lease for safe cleanup.
      const lease = standardFlow.current;
      const flowLeaseId = !bot && !closingAudio.current && lease?.retained && lease.owner.sessionId === submittingSessionId
        && flowControllerRef.current?.isActive() ? lease.owner.leaseId : undefined;
      const tracked = supportsTrackedSend
        ? bridge.sendTrackedPrompt(
            value,
            images,
            imageAttachments.map((attachment) => attachment.name),
            snapshot.files,
            visualizationChip ? { visualizationContext: visualizationChip } : flowLeaseId ? { flowLeaseId } : undefined,
          )
        : null;
      if (supportsTrackedSend && !tracked) {
        notifySendFailure(undefined, submittingSessionId);
        return;
      }
      const queued = tracked?.queued ?? bridge.sendPrompt(
        value,
        images,
        imageAttachments.map((attachment) => attachment.name),
        snapshot.files,
      );
      if (bot && tracked) replyPlayer.current?.track(tracked, 'text');
      if (!flowModeRef.current && !bot && bridge.activeBotId === undefined && voicePrefs.autoPlayReplies && audio && tracked) {
        const autoplayTokenOwner = { kind: 'autoplay', id: tracked.token.clientTurnId } satisfies NativeAudioOwner;
        submittedAutoplayOwner = autoplayTokenOwner;
        autoplayOwner.current = autoplayTokenOwner;
        const offTrackedSpeech = bridge.subscribeTrackedSpeech(tracked.token, (event) => {
          if (event.type !== 'completion') return;
          offTrackedSpeech();
          if (autoplaySubscription.current === offTrackedSpeech) autoplaySubscription.current = null;
          void previousAutoplayStopped.then(async () => {
            if (autoplayOwner.current?.id !== autoplayTokenOwner.id) return;
            if (event.terminal === 'stale' || !shouldAutoplayTrackedReply(activeAudioSessionId.current, tracked.token.sessionId, document.hidden)) return;
            const spoken = sanitizeSpeakableText(event.text);
            if (!spoken) return;
            await bridge.audioExecute({
              type: 'speak',
              text: spoken,
              language: resolveAudioLanguage(voicePrefs.language, typeof navigator !== 'undefined' ? navigator.language : 'en-US'),
              rate: voicePrefs.rate,
              ...(voicePrefs.speech.voice ? {
                voice: voicePrefs.speech.voice.source === 'offline'
                  ? `sherpa:${voicePrefs.speech.voice.modelId ?? voicePrefs.speech.offlineModelId ?? ''}:${voicePrefs.speech.voice.id}`
                  : `${voicePrefs.speech.voice.source}:${voicePrefs.speech.voice.id}`,
              } : {}),
            }, bridge.bootstrap?.settings.voiceRevision ?? 0);
          }).catch(() => undefined).finally(() => {
            if (autoplayOwner.current?.id === autoplayTokenOwner.id) autoplayOwner.current = null;
          });
        });
        submittedAutoplaySubscription = offTrackedSpeech;
        autoplaySubscription.current = offTrackedSpeech;
      }
      // The bridge has already appended the pending bubble. A slow host ACK
      // must never clear the next draft, even if it has identical content.
      if (tracked) submittedDrafts.current.set(tracked.token, submittedDraft);
      clearComposer(submittingSessionId);
      imageAttachmentsRef.current = [];
      bumpDraftGeneration(submittingSessionId);
      clearedGeneration = draftGenerationFor(submittingSessionId);
      await queued;
    } catch {
      submittedAutoplaySubscription?.();
      if (autoplaySubscription.current === submittedAutoplaySubscription) autoplaySubscription.current = null;
      if (submittedAutoplayOwner && autoplayOwner.current?.id === submittedAutoplayOwner.id) autoplayOwner.current = null;
      if (submittingSessionId && clearedGeneration === draftGenerationFor(submittingSessionId)
        && !draftsBySession.current.has(submittingSessionId)) {
        // clearComposer revoked the original blob URLs. Rebuild previews only on failure.
        const restoredImages = submittedDraft.images.map(image => ({
          ...image, previewUrl: `data:${image.media_type};base64,${image.base64}`,
        }));
        if (draftSessionId.current !== submittingSessionId) {
          draftsBySession.current.set(submittingSessionId, { ...submittedDraft, images: restoredImages });
          bumpDraftGeneration(submittingSessionId);
        } else if (input.current && !input.current.innerHTML && !imageAttachmentsRef.current.length) {
          input.current.innerHTML = submittedDraft.html;
          promptHistory.current = submittedHistory;
          setText(submittedDraft.text);
          setSelectedFiles(submittedDraft.files);
          setImageAttachments(restoredImages);
          setVisualizationChip(visualizationChip);
          markDraftEdited();
        }
      }
      notifySendFailure(undefined, submittingSessionId);
    }
  };

  const chooseSlashCommand = (name: string) => {
    const editor = input.current;
    if (!editor) {
      setSlashQuery(null);
      return;
    }
    const insertion = activeSlashRange.current?.cloneRange() ?? editorSelection(editor);
    insertion.deleteContents();
    const command = document.createTextNode(`${slashCommandText(name)} `);
    insertion.insertNode(command);
    const caret = document.createRange();
    caret.setStart(command, command.length);
    caret.collapse(true);
    applyEditorSelection(caret);
    savedEditorSelection.current = caret.cloneRange();
    activeSlashRange.current = null;
    activeSlashQuery.current = null;
    setSlashQuery(null);
    // Keep the completed token closed through the matching keyup; typing any
    // new character clears this guard in onInput.
    slashDismissed.current = true;
    setSlashResultIndex(0);
    syncPromptState();
    focusPrompt(caret);
  };

  const focusPrompt = (range?: Range | null) => {
    window.requestAnimationFrame(() => {
      const editor = input.current;
      if (!editor) return;
      editor.focus();
      applyEditorSelection(range ?? savedEditorSelection.current ?? editorSelection(editor));
    });
  };

  const chooseFile = (path: string, attachment = false) => {
    const editor = input.current;
    if ((!filePicker && !attachment) || !editor) return;
    const range = !attachment && filePicker?.source === 'mention'
      ? activeMentionRange.current
      : savedEditorSelection.current;
    const insertion = range?.cloneRange() ?? editorSelection(editor);
    if (!attachment && filePicker?.source === 'mention') insertion.deleteContents();

    const duplicate = [...editor.querySelectorAll<HTMLElement>(FILE_MENTION_SELECTOR)]
      .some((token) => token.dataset.fileMention === path);
    let caret = insertion;
    if (!duplicate) {
      const token = createFileMention(path, t.accent);
      const cursorNode = document.createTextNode(ZERO_WIDTH_SPACE);
      const fragment = document.createDocumentFragment();
      fragment.append(token, cursorNode);
      insertion.insertNode(fragment);
      caret = document.createRange();
      caret.setStart(cursorNode, 1);
      caret.collapse(true);
    } else {
      caret.collapse(true);
    }
    applyEditorSelection(caret);
    savedEditorSelection.current = caret.cloneRange();
    activeMentionRange.current = null;
    mentionDismissed.current = true;
    syncPromptState();
    setFilePicker(null);
    setFileResults([]);
    focusPrompt(caret);
  };

  const dismissMentions = () => {
    mentionDismissed.current = true;
    setFilePicker(null);
    focusPrompt();
  };

  const consumeMentionQuery = (): Range | null => {
    const editor = input.current;
    if (!editor) return null;
    const range = (filePicker?.source === 'mention' ? activeMentionRange.current : savedEditorSelection.current)?.cloneRange()
      ?? editorSelection(editor);
    if (filePicker?.source === 'mention') range.deleteContents();
    range.collapse(true);
    savedEditorSelection.current = range.cloneRange();
    activeMentionRange.current = null;
    mentionDismissed.current = true;
    setFilePicker(null);
    return range;
  };

  const consumedLocalAppDraft = useRef<number>();
  useEffect(() => {
    if (!localAppDraft || !input.current || consumedLocalAppDraft.current === localAppDraft.nonce) return;
    const disposition = localAppDraftDisposition(localAppDraft, bridge.activeSession, bridge.sessionLoading);
    if (disposition === 'wait') return;
    consumedLocalAppDraft.current = localAppDraft.nonce;
    onLocalAppDraftConsumed?.(localAppDraft.nonce);
    if (disposition === 'discard') return;
    const prefix = localAppAuthoringPrompt(localAppDraft);
    const editor = input.current;
    editor.append(document.createTextNode(`${richPromptSnapshot(editor).text ? '\n' : ''}${prefix}`));
    syncPromptState();
    const caret = document.createRange();
    caret.selectNodeContents(editor); caret.collapse(false);
    focusPrompt(caret);
  }, [localAppDraft, activeSessionId, bridge.activeSession?.projectPath, bridge.sessionLoading, onLocalAppDraftConsumed]);

  const chooseMention = (entry: MentionMenuEntry) => {
    if (entry.disabled) return;
    if (entry.path !== undefined) { chooseFile(entry.path); return; }
    if (entry.action === 'files') {
      setFilePicker((current) => current ? { ...current, query: '', view: 'files' } : current);
      window.requestAnimationFrame(() => fileSearchInput.current?.focus());
      return;
    }
    const caret = consumeMentionQuery();
    if (!caret) return;
    if (entry.mention && input.current) {
      const href = contextMentionHref(entry.mention);
      const duplicate = [...input.current.querySelectorAll<HTMLElement>('[data-context-mention]')]
        .some((token) => token.dataset.contextMention === href);
      if (!duplicate) {
        const token = createFileMention(entry.mention.target, t.accent);
        delete token.dataset.fileMention;
        token.dataset.contextMention = href;
        token.setAttribute('href', href);
        token.setAttribute('aria-label', tr('desktop_navigation_mention_named', tr(({ skill: 'chat_tool_verb_skill', plugin: 'skills_source_plugin', file: 'desktop_navigation_file', folder: 'desktop_navigation_folder' } as const)[entry.mention.kind]), entry.mention.name));
        token.querySelector('svg')?.replaceWith(document.createTextNode('@'));
        token.querySelector('span')!.textContent = entry.mention.name;
        const spacer = document.createTextNode(ZERO_WIDTH_SPACE);
        const fragment = document.createDocumentFragment();
        fragment.append(token, spacer);
        caret.insertNode(fragment);
        caret.setStart(spacer, 1);
        caret.collapse(true);
      }
    } else if (entry.action === 'goal' && input.current) {
      // Goal has arguments; prepare the command and leave submission to the user.
      // Keep any existing draft, attachments and references intact.
      const start = document.createRange();
      start.selectNodeContents(input.current);
      start.collapse(true);
      const prefix = document.createTextNode('/goal ');
      start.insertNode(prefix);
      caret.selectNodeContents(input.current);
      caret.collapse(false);
      slashDismissed.current = true;
    } else if (entry.action === 'plan') {
      void bridge.setPlanMode(true).catch(() => setImageNotice(tr('desktop_chat_plan_enable_failed')));
    } else if (entry.action === 'attach') {
      imageFileInput.current?.click();
    }
    savedEditorSelection.current = caret.cloneRange();
    syncPromptState();
    focusPrompt(caret);
  };

  const openFileMenu = () => {
    if (filePicker?.source === 'button') {
      setFilePicker(null);
      input.current?.focus();
      return;
    }
    setSlashQuery(null);
    activeSlashRange.current = null;
    mentionDismissed.current = false;
    setPreviewPath(null);
    setFilePicker({ source: 'button', query: '', view: 'all' });
    setModelOpen(false);
    setModelSubmenu(null);
    setPermissionOpen(false);
  };

  const filePickerKeyDown = (event: KeyboardEvent<HTMLInputElement | HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (fileMenuOpen) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setFileResultIndex((index) => moveSlashSelectionIndex(index, 'next', mentionEntries.length));
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setFileResultIndex((index) => moveSlashSelectionIndex(index, 'previous', mentionEntries.length));
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        dismissMentions();
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        const selected = mentionEntries[fileResultIndex];
        if (selected) chooseMention(selected);
        return;
      }
    }
  };
  const slashPickerKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!slashMenuOpen) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      slashDismissed.current = true;
      setSlashQuery(null);
      activeSlashRange.current = null;
      activeSlashQuery.current = null;
      return;
    }
    const direction = slashNavigationDirection(event.key);
    if (direction) {
      event.preventDefault();
      setSlashResultIndex((index) => moveSlashSelectionIndex(index, direction, slashCommands.length));
      return;
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      const selected = slashCommands[slashResultIndex];
      if (selected) chooseSlashCommand(selected.name);
      else {
        setSlashQuery(null);
        activeSlashRange.current = null;
      }
    }
  };
  function placeRecalledCaret(editor: HTMLDivElement) {
    const caret = document.createRange();
    caret.selectNodeContents(editor);
    caret.collapse(false);
    if (document.activeElement === editor) applyEditorSelection(caret);
    savedEditorSelection.current = caret.cloneRange();
    // Recall is literal text, even when the message starts with / or @.
    slashDismissed.current = true;
    mentionDismissed.current = true;
    setSlashQuery(null);
    setFilePicker(null);
    activeSlashRange.current = null;
    activeSlashQuery.current = null;
    activeMentionRange.current = null;
  }

  const editPendingPrompt = async (sessionId: string, prompt: NarrationRunItem) => {
    if (withdrawing.current.has(sessionId)) return;
    const generation = draftGenerationFor(sessionId);
    withdrawing.current.add(sessionId);
    try {
      // Once a newer draft owns the editor, leave the withdrawn message as
      // an unsent history row. Never splice the two messages together.
      const token = await bridge.withdrawPendingPrompt(sessionId, prompt, () => {
        if (draftGenerationFor(sessionId) !== generation || !input.current) return false;
        if (draftSessionId.current !== sessionId) return !draftsBySession.current.has(sessionId);
        return !imageAttachmentsRef.current.length && !input.current.querySelector('[data-file-mention], [data-context-mention]')
          && !(input.current.textContent ?? '').split(ZERO_WIDTH_SPACE).join('').length;
      });
      if (!token) return;
      const original = submittedDrafts.current.get(token);
      const restored = document.createElement('div');
      // Only local composer snapshots carry markup. Transcript text stays literal.
      if (original) restored.innerHTML = original.html;
      else restored.textContent = prompt.text;
      const images = original?.images.map(image => ({
        ...image, previewUrl: `data:${image.media_type};base64,${image.base64}`,
      })) ?? [];
      const editor = input.current;
      if (!editor || draftSessionId.current !== sessionId) {
        draftsBySession.current.set(sessionId, { ...richPromptSnapshot(restored), html: restored.innerHTML, images });
        bumpDraftGeneration(sessionId);
        return;
      }
      editor.replaceChildren(...restored.childNodes);
      if (images.length) setImageAttachments(images);
      if (prompt.visualizationContext) setVisualizationChip(prompt.visualizationContext);
      setSendFailure(null);
      placeRecalledCaret(editor);
      syncPromptState();
    } catch {
      notifySendFailure(tr('desktop_chat_withdraw_failed'), sessionId);
    } finally {
      withdrawing.current.delete(sessionId);
    }
  };

  const recallPromptHistory = (event: KeyboardEvent<HTMLDivElement>): boolean => {
    if ((event.key !== 'ArrowUp' && event.key !== 'ArrowDown')
      || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return false;
    const editor = input.current;
    const selection = window.getSelection();
    if (!editor || !selection?.isCollapsed || !selection.rangeCount
      || !editor.contains(selection.getRangeAt(0).commonAncestorContainer)) return false;
    let history = promptHistory.current;
    if (history && history.html !== editor.innerHTML) {
      promptHistory.current = null;
      history = null;
    }
    if (!history) {
      // Begin recall only from an empty editor; a browser placeholder <br> is empty too.
      if (event.key !== 'ArrowUp' || (editor.textContent ?? '').split(ZERO_WIDTH_SPACE).join('').length
        || editor.querySelector('[data-file-mention], [data-context-mention]') || imageAttachmentsRef.current.length) return false;
      // A local send may still be waiting for session_started to set the history key.
      if (!activeSessionId || (bridge.conversation.sessionKey && bridge.conversation.sessionKey !== activeSessionId)) return false;
      if (sideChat?.side.queued.length) {
        event.preventDefault();
        if (!imageReads && !event.repeat && sideChat.controller.editLastQueuedPrompt(sideChat.side)) {
          editingSideRevision.current = sideChat.side.draftRevision + 1;
        }
        return true;
      }
      const entries: string[] = [];
      let pending: NarrationRunItem | undefined;
      for (const item of bridge.conversation.items) {
        if (item.type !== 'narration' || item.role !== 'user' || !item.text.trim()) continue;
        if (!sideChat && item.delivery === 'pending') pending = item;
        else entries.push(item.text);
      }
      if (pending?.transcriptRowToken && bridge.canWithdrawPendingPrompt(activeSessionId, pending.transcriptRowToken)) {
        event.preventDefault();
        if (!imageReads && !visualizationChip && !event.repeat) void editPendingPrompt(activeSessionId, pending);
        return true;
      }
      if (!entries.length || !bridge.conversation.sessionKey) return false;
      history = { entries, index: entries.length, html: editor.innerHTML };
    } else {
      // Within recalled text, keep normal multiline cursor movement until its boundary.
      const range = selection.getRangeAt(0);
      const remaining = document.createRange();
      remaining.selectNodeContents(editor);
      remaining.setEnd(range.startContainer, range.startOffset);
      const before = richPromptText(remaining.cloneContents());
      remaining.selectNodeContents(editor);
      remaining.setStart(range.endContainer, range.endOffset);
      if (before.length && richPromptText(remaining.cloneContents()).length) return false;
    }
    event.preventDefault();
    history.index = Math.max(0, Math.min(history.entries.length,
      history.index + (event.key === 'ArrowUp' ? -1 : 1)));
    editor.textContent = history.entries[history.index] ?? '';
    placeRecalledCaret(editor);
    syncPromptState();
    if (history.index < history.entries.length) promptHistory.current = { ...history, html: editor.innerHTML };
    return true;
  };

  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (promptSuggestion && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
      if (event.key === 'Tab' || event.key === 'ArrowRight') {
        event.preventDefault();
        acceptPromptSuggestion();
        return;
      }
    }
    // Enter on a focused reference follows the link instead of submitting the draft.
    const reference = event.target instanceof Element
      ? event.target.closest<HTMLElement>('[data-context-mention], [data-file-mention]') : null;
    if (reference) {
      if (event.key === 'Enter') { event.preventDefault(); reference.click(); }
      return;
    }
    filePickerKeyDown(event);
    if (slashMenuOpen) {
      slashPickerKeyDown(event);
      if (event.defaultPrevented) return;
    }
    if (event.defaultPrevented) return;
    if (recallPromptHistory(event)) return;
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submit();
    }
  };
  const keyUp = (event: KeyboardEvent<HTMLDivElement>) => {
    // Arrow navigation changes only the active palette row. Re-running caret
    // detection on the matching keyup can reconcile against stale query state
    // and overwrite the index selected during keydown.
    if (slashMenuOpen && slashNavigationDirection(event.key)) return;
    if (fileMenuOpen && ['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(event.key)) return;
    updateActiveCompletions();
  };

  const copyPromptReferences = (event: ClipboardEvent<HTMLDivElement>) => {
    const editor = input.current;
    const selection = window.getSelection();
    if (!editor || !selection?.rangeCount || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    if (!editor.contains(range.commonAncestorContainer)) return;
    const fragment = document.createElement('div');
    fragment.append(range.cloneContents());
    if (!fragment.querySelector('[data-context-mention], [data-file-mention]')) return;
    const snapshot = richPromptSnapshot(fragment);
    event.preventDefault();
    event.clipboardData.setData('text/plain', promptWithFileMentions(snapshot.text, snapshot.files));
    if (event.type === 'cut') {
      range.deleteContents();
      syncPromptState();
      updateActiveCompletions();
    }
  };

  const pastePlainText = (event: ClipboardEvent<HTMLDivElement>) => {
    const clipboardImages = [...event.clipboardData.items]
      .filter((item) => item.kind === 'file')
      .map((item) => item.getAsFile())
      .filter((file): file is File => Boolean(file));
    if (clipboardImages.length) {
      event.preventDefault();
      void addFiles(clipboardImages);
      return;
    }
    event.preventDefault();
    const editor = input.current;
    if (!editor) return;
    const range = editorSelection(editor);
    range.deleteContents();
    const value = event.clipboardData.getData('text/plain');
    const node = document.createTextNode(value);
    range.insertNode(node);
    range.setStart(node, node.length);
    range.collapse(true);
    applyEditorSelection(range);
    savedEditorSelection.current = range.cloneRange();
    syncPromptState();
    updateActiveCompletions();
  };
  const proactivity = !sideChat && bridge.desktop.conversationControls?.proactivity;
  const workspace = bridge.bootstrap?.workspace;
  const providerConfigured = bridge.bootstrap?.providerAccountSnapshot?.modelAvailability?.some(model => model.eligibleAccountIds.length > 0) ?? false;
  const accountUnavailableReason = !providerConfigured ? providerAccountUnavailableReasons(bridge.bootstrap?.providerAccountSnapshot).map(key => tr(key)).join(' · ') : '';
  const recoveryModel = !sideChat && !bot && !bridge.running && !bridge.sessionLoading && bridge.conversation?.creditsExhausted
    ? chatGptRecoveryModel(bridge.desktop.currentModel, bridge.bootstrap?.providerAccountSnapshot, bridge.bootstrap?.settings.modelPickerVisibility)
    : undefined;
  const goal = composerGoalState(bridge.conversation?.items ?? []);
  const goalActive = goal.active;
  const promptPlaceholder = !ready
    ? !workspace?.path || workspace.recovery
      ? tr('desktop_prompt_project')
      : !providerConfigured
        ? accountUnavailableReason || tr('desktop_prompt_provider')
        : tr('desktop_prompt_engine')
    : goalActive
        ? tr('desktop_prompt_goal')
        : bridge.running
          ? tr('desktop_prompt_working')
          : tr('desktop_prompt_anything');
  const hasPrompt = Boolean(text.trim() || selectedFiles.length);
  const promptSuggestion = !sideChat && bridge.conversation.promptSuggestion?.uuid !== rejectedSuggestionUuid && ready && !bridge.running && !promptComposing && !text.length
    && !bridge.isCancelling && !bridge.pendingPermission && !bridge.pendingAskUserQuestion
    && !selectedFiles.length && !imageAttachments.length && !visualizationChip
    && !filePicker && slashQuery === null
    ? bridge.conversation.promptSuggestion?.suggestion : undefined;
  useEffect(() => {
    const update = () => setSuggestionWindowFocused(document.visibilityState === 'visible' && document.hasFocus());
    window.addEventListener('focus', update);
    window.addEventListener('blur', update);
    document.addEventListener('visibilitychange', update);
    update();
    return () => {
      window.removeEventListener('focus', update);
      window.removeEventListener('blur', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, []);
  useEffect(() => {
    const sessionId = bridge.conversation.sessionKey;
    if (sideChat || !ready || !sessionId) return;
    void bridge.updatePromptSuggestionContext({ session_id: sessionId,
      focus: suggestionWindowFocused ? 'focused' : 'blurred',
      input_empty: !text.length && !promptComposing && !selectedFiles.length && !imageAttachments.length && !visualizationChip,
      pending_permission: Boolean(bridge.pendingPermission || bridge.pendingAskUserQuestion), elicitation_active: false,
    }).catch(() => undefined);
  }, [ready, bridge.conversation.sessionKey, bridge.updatePromptSuggestionContext, suggestionWindowFocused,
    text, promptComposing, selectedFiles.length, imageAttachments.length, visualizationChip,
    bridge.pendingPermission, bridge.pendingAskUserQuestion]);
  useEffect(() => {
    const sessionId = bridge.conversation.sessionKey;
    if (sideChat || !ready || !sessionId) return;
    return () => {
      void bridge.updatePromptSuggestionContext({ session_id: sessionId, focus: 'blurred',
        input_empty: false, pending_permission: false, elicitation_active: false }).catch(() => undefined);
    };
  }, [ready, bridge.conversation.sessionKey, bridge.updatePromptSuggestionContext]);
  useEffect(() => {
    if (sideChat) return;
    const suggestion = bridge.conversation.promptSuggestion;
    if (!suggestion || shownSuggestionUuids.current.has(suggestion.uuid) || rejectedSuggestionUuid === suggestion.uuid) return;
    if (!promptSuggestion) {
      setRejectedSuggestionUuid(suggestion.uuid);
      void bridge.promptSuggestionFeedback(suggestion.session_id, suggestion.uuid, 'dismissed').catch(() => undefined);
      return;
    }
    shownSuggestionUuids.current.add(suggestion.uuid);
    void bridge.promptSuggestionFeedback(suggestion.session_id, suggestion.uuid, 'shown').catch(() => undefined);
  }, [promptSuggestion, bridge.conversation.promptSuggestion, bridge.promptSuggestionFeedback, rejectedSuggestionUuid]);
  const acceptPromptSuggestion = () => {
    const editor = input.current;
    if (!editor || !promptSuggestion || richPromptSnapshot(editor).text.length) return;
    if (sideChat) return;
    const suggestion = bridge.conversation.promptSuggestion;
    if (suggestion) void bridge.promptSuggestionFeedback(suggestion.session_id, suggestion.uuid, 'accepted').catch(() => undefined);
    editor.textContent = promptSuggestion;
    syncPromptState();
    editor.focus();
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  };
  const draftCommand = parseSlashCommandPrefix(text);
  const decorateCommand = Boolean(draftCommand && !hasMentionTokens);
  const promptTextStyle: CSSProperties = draftCommand ? { paddingLeft: 50 } : {};
  const copyDecoratedPrompt = (event: ClipboardEvent<HTMLDivElement>) => {
    const selection = window.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed
      || !event.currentTarget.contains(selection.getRangeAt(0).commonAncestorContainer)) return;
    // The editor's ink is hidden behind a visual layer. Copy plain source text
    // so a rich-text destination never inherits that transparent styling.
    event.clipboardData.setData('text/plain', selection.toString());
    event.preventDefault();
    if (event.type === 'cut') document.execCommand('delete');
  };
  useLayoutEffect(() => {
    if (commandMirror.current && input.current) {
      commandMirror.current.scrollTop = input.current.scrollTop;
      commandMirror.current.scrollLeft = input.current.scrollLeft;
    }
  }, [text, decorateCommand]);
  const canStop = bridge.running || (!sideChat && runningSubagentIds(bridge.runtimeCenter).length > 0);
  const stopTurnButton = (
    <button
      type="button"
      className="composer-submit-button"
      disabled={!canStop || hasPrompt || bridge.isCancelling || !!(child && !child.conversation.running)}
      tabIndex={canStop && !hasPrompt ? 0 : -1}
      onClick={() => invoke(() => bridge.cancel())}
      aria-label={sideChat ? tr('desktop_navigation_stop_side') : bridge.isCancelling ? (bridge.running ? tr('desktop_chat_stopping_turn') : tr('desktop_chat_stopping_agents')) : (bridge.running ? tr('desktop_chat_stop_turn') : tr('desktop_chat_stop_agents'))}
      title={bridge.isCancelling ? tr('chat_stopping') : tr('desktop_stop')}
      style={bridge.isCancelling ? { cursor: 'wait' } : undefined}
    ><ComposerActionIcon action="stop" /></button>
  );
  return (
    <div className="desktop-composer-dock" style={{ flexShrink: 0, padding: '12px var(--conversation-gutter) 20px', background: t.stageBg }}>
      {typeof document !== 'undefined' && createPortal(<SendFailureNotice
        message={sendFailure && sendFailure.sessionId === activeSessionId ? sendFailure.message : null}
        dismissLabel={tr('chat_dismiss_error')}
        onDismiss={() => setSendFailure(null)}
        style={{
          '--send-failure-border': t.borderStrong,
          '--send-failure-surface': t.surface,
          '--send-failure-text': t.text,
        } as CSSProperties}
      />, document.body)}
      {bot && replyKey && replyState !== 'idle' && !flowMode && <div className="bot-reply-playback">
        <button type="button" disabled={replyState === 'stopping' || voiceState === 'listening'}
          onClick={() => botSpeaking ? replyPlayer.current?.stop() : void replyPlayer.current?.play()}>
          <Icon name={botSpeaking ? 'stop' : 'waveform'} size={15} />
          {tr(replyState === 'stopping' ? 'bots_audio_stopping' : botSpeaking ? 'composer_stop' : 'bots_audio_play')}
        </button>
        <span role={replyProblem ? 'alert' : 'status'}>{replyProblem ? botVoiceProblemLabel(replyProblem)
          : replyState === 'failed' ? tr('bots_voice_unavailable') : replyState === 'unconfirmed' ? '' : bot.name}
          {replyState === 'unconfirmed' && ' ' + tr('desktop_flow_playback_unconfirmed')}</span>
        {replyProblem && <button type="button" onClick={() => {
          if (bot.voice?.service && onOpenBotVoice) onOpenBotVoice(bot.botId);
          else onOpenSettingsPage('voice');
        }}>{tr('bots_tab_voice')}</button>}
      </div>}
      {audioGuidance && <AudioSetupGuide guidance={audioGuidance} accountName={quotaName}
        onOpenSettings={() => onOpenSettingsPage('voice')} onDismiss={() => setAudioGuidance(null)} />}
      {!sideChat && bridge.desktop.storagePaused ? <SessionStorageNotice key={activeSessionId}
        disabled={!ready || bridge.sessionLoading || bridge.running}
        onRetry={() => bridge.sendPrompt('继续之前因磁盘空间不足而暂停的任务，沿用此会话和已有历史。')} /> : null}
      {!sideChat && !ready && accountUnavailableReason && <div className="provider-account-unavailable" role="status" aria-live="polite" style={{ color: t.warn, fontSize: 12, padding: '4px 2px 8px' }}>{accountUnavailableReason}</div>}
      {recoveryModel && modelControlReady && <div role="status" style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '4px 2px 8px', color: t.warn, fontSize: 12 }}>
        <span>{tr('provider_accounts_api_credits_exhausted')}</span>
        <button type="button" onClick={() => invoke(() => bridge.setModel(recoveryModel))}
          style={{ border: 0, background: 'transparent', padding: '3px 0', color: t.accent, font: 'inherit', cursor: 'pointer' }}>
          {tr('provider_accounts_switch_chatgpt')}
        </button>
      </div>}
      {goalActive && <GoalStatus key={`${activeSessionId}:${goal.objective}`} objective={goal.objective}
        disabled={!ready || bridge.sessionLoading} running={bridge.running} cancelling={bridge.isCancelling}
        turnStartedAt={bridge.conversation.turnStartedAt}
        onClear={sideChat ? undefined : async () => { await bridge.runSlashCommand('/goal clear', []); }}
        onPause={() => bridge.cancel()}
        onResume={async () => {
          if (sideChat) notifySendFailure(tr('desktop_chat_side_main_required'));
          else await bridge.sendPrompt('Continue pursuing the current goal.');
        }} />}
      <ComposerSurface
        className={sideChat ? "beta-composer side-chat-composer" : "beta-composer"}
        onDragOver={(event) => {
          if (!ready || !event.dataTransfer.types.includes('Files')) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = 'copy';
          setImageDragActive(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setImageDragActive(false);
        }}
        onDrop={(event) => {
          event.preventDefault();
          setImageDragActive(false);
          void addFiles([...event.dataTransfer.files]);
        }}
        style={{
          '--composer-border': imageDragActive ? t.accent : t.borderStrong,
          '--composer-surface': imageDragActive ? t.accentBg : t.surface,
          '--composer-ink': t.text,
          '--composer-accent': t.accent2,
          '--composer-on-accent': t.windowBg,
          '--composer-stop': t.danger,
        } as CSSProperties}
      >
        {!bridge.sessionLoading && bridge.conversation.commandResult && !slashMenuOpen && !fileMenuOpen && !previewPath && !modelOpen && !permissionOpen && (
          <CommandResultPanel
            key={`${bridge.conversation.sessionKey}:${bridge.conversation.commandResult.id}`}
            item={bridge.conversation.commandResult}
            usageSource={{ sessionId: activeSessionId ?? '', title: bridge.bootstrap?.projectCatalogs?.[bridge.activeSession?.projectPath ?? '']?.sessions
              .find(s => s.uuid === activeSessionId)?.title ?? bridge.desktop.sessions.find(s => s.uuid === activeSessionId)?.title,
              version: bridge.bootstrap?.versions?.app, accountWeek: bridge.providerAccounts?.accountWeek,
              loadContext: bridge.getSessionUsageContext }}
            onClose={() => { bridge.dismissCommandResult(); focusPrompt(); }}
            onDismiss={bridge.dismissCommandResult}
          />
        )}
        {imageAttachments.length > 0 && (
          <ul className="composer-image-attachments" aria-label={tr('desktop_chat_image_attachments')} style={{
            '--composer-attachment-text': t.text2,
            '--composer-attachment-fill': t.surfaceHover,
          } as CSSProperties}>
            {imageAttachments.map((attachment) => (
              <li className="composer-image-attachment" key={attachment.id} title={attachment.name}>
                <ImagePreview src={attachment.previewUrl} alt={attachment.name} composerAttachment />
                <button type="button" className="composer-image-remove" aria-label={tr('desktop_chat_remove_named', attachment.name)}
                  title={tr('desktop_chat_remove_image')} onClick={() => removeImage(attachment.id)}>
                  <span aria-hidden="true"><Icon name="x" size={12} stroke={2} /></span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {imageNotice && <div role="status" style={{ padding: '0 18px 9px', color: t.warn, fontSize: 10.5 }}>{imageNotice}</div>}
        {visualizationChip && (
          <div style={{ padding: '10px 18px 0' }}>
            <VisualizationContextBadge chip={visualizationChip} onDismiss={() => setVisualizationChip(null)} />
          </div>
        )}
        {fusionDraft && <FusionStrategyPicker catalogJson={bridge.fusionCatalogEvent?.catalog_json}
          value={typedFusion ?? selectedFusion} explicit={Boolean(typedFusion)} disabled={!ready || bridge.running}
          onChange={(reference) => setFusionChoice({ sessionId: activeSessionId, reference })}
          onSettings={() => onOpenSettingsPage('fusion')} />}
        <ComposerEditor>
          <div
            ref={input}
            className="beta-rich-prompt composer-editor-control"
            role="textbox"
            contentEditable={!child?.closing && !child?.restoring}
            suppressContentEditableWarning
            spellCheck
            data-placeholder={promptSuggestion ? '' : promptPlaceholder}
            data-empty={!hasPrompt ? 'true' : 'false'}
            data-command-decorated={decorateCommand || undefined}
            onInput={() => { if (bridge.conversation.commandResult) bridge.dismissCommandResult(); mentionDismissed.current = false; slashDismissed.current = false; setImageNotice(null); syncPromptState(); updateActiveCompletions(); }}
            onFocus={() => { slashDismissed.current = false; savePromptSelection(); updateActiveCompletions(); }}
            onBlur={savePromptSelection}
            onKeyUp={keyUp}
            onMouseUp={updateActiveCompletions}
            onKeyDown={keyDown}
            onPaste={pastePlainText}
            onCopy={(event) => { copyPromptReferences(event); if (!event.defaultPrevented && decorateCommand) copyDecoratedPrompt(event); }}
            onCut={(event) => { copyPromptReferences(event); if (!event.defaultPrevented && decorateCommand) copyDecoratedPrompt(event); }}
            onClick={(event) => {
              const token = (event.target as HTMLElement).closest<HTMLElement>('[data-context-mention], [data-file-mention]');
              if (!token) return;
              event.preventDefault();
              const mention = parseContextMentionHref(token.dataset.contextMention ?? '');
              if (mention) onOpenSettingsPage(mention.kind === 'skill' ? 'skills' : 'plugins');
              else if (token.dataset.fileMention) {
                setFilePicker(null);
                setSlashQuery(null);
                setPreviewPath(token.dataset.fileMention);
              }
            }}
            onCompositionStart={() => { setPromptComposing(true); }}
            onCompositionEnd={() => { setPromptComposing(false); syncPromptState(); updateActiveCompletions(); }}
            onScroll={(event) => {
              if (!commandMirror.current) return;
              commandMirror.current.scrollTop = event.currentTarget.scrollTop;
              commandMirror.current.scrollLeft = event.currentTarget.scrollLeft;
            }}
            aria-label={sideChat ? tr('desktop_navigation_side_message') : tr('desktop_chat_prompt')}
            aria-multiline="true"
            aria-disabled={!!child?.closing || !!child?.restoring}
            aria-autocomplete="list"
            aria-controls={slashMenuOpen ? 'slash-command-results' : fileMenuOpen && filePicker?.source === 'mention' ? 'mention-results' : undefined}
            aria-describedby={slashMenuOpen ? 'slash-command-hint' : fileMenuOpen ? 'mention-hint' : argumentHint ? 'composer-slash-argument-hint' : undefined}
            aria-expanded={slashMenuOpen || (fileMenuOpen && filePicker?.source === 'mention')}
            aria-activedescendant={slashMenuOpen && slashCommands[slashResultIndex]
              ? `slash-command-result-${slashResultIndex}`
              : fileMenuOpen && filePicker?.source === 'mention' && mentionEntries[fileResultIndex]
                ? `mention-result-${fileResultIndex}`
                : undefined}
            style={{ ...promptTextStyle, color: decorateCommand ? 'transparent' : t.text, caretColor: t.text, cursor: 'text' }}
          />
          {bridge.conversation.promptSuggestionNotice && (
            <div className="composer-prompt-suggestion-notice" role="status" style={{ color: t.text4 }}>{bridge.conversation.promptSuggestionNotice}</div>
          )}
          {promptSuggestion && (
            <button type="button" className="composer-prompt-suggestion" onClick={acceptPromptSuggestion}
              onMouseDown={(event) => event.preventDefault()} style={{ color: t.text4 }}
              aria-label={tr('desktop_chat_use_suggestion', promptSuggestion)} title={tr('desktop_chat_accept_suggestion')}>
              <span>{promptSuggestion}</span><kbd aria-hidden="true">Tab</kbd>
            </button>
          )}
          {draftCommand && (
            <span className="composer-command-marker"><CommandIcon command={draftCommand.name} size={28} /></span>
          )}
          {draftCommand && decorateCommand && (
            <div ref={commandMirror} className="composer-command-mirror composer-editor-control" aria-hidden="true" style={{
              ...promptTextStyle, color: t.text,
              '--command-identity-color': commandPaletteColor(draftCommand.name, t.dark),
            } as CSSProperties}>
              <span className="composer-command-prefix">
                {draftCommand.prefix.slice(0, draftCommand.prefix.indexOf('/'))}<span className="composer-command-slash">/</span>{draftCommand.name}
              </span>{draftCommand.rest}
            </div>
          )}
          {argumentHint && <ComposerSlashArgumentHint editor={input} text={text} hint={argumentHint} color={t.text4} />}
        </ComposerEditor>
        {previewPath && <FileMentionPreview key={`${activeSessionId}:${previewPath}`} path={previewPath} bridge={bridge} onClose={() => { setPreviewPath(null); focusPrompt(); }} />}
        {slashMenuOpen && (
          <div ref={slashControl} className="slash-command-menu" style={commandMenuStyle(t)}>
            <div className="slash-command-header">
              <span className="slash-command-header-mark" aria-hidden="true">/</span>
              <strong>{tr('plugins_detail_commands')}</strong>
              {slashQuery && <span className="slash-command-query mono">/{slashQuery}</span>}
              <span className="slash-command-count">{tr('desktop_chat_matches', slashCommands.length)}</span>
            </div>
            <div id="slash-command-results" className="slash-command-list" role="listbox" aria-label={tr('slash_commands_title')}>
              {slashCommands.length === 0 && (
                <div className="slash-command-empty" role="status">
                  {tr('desktop_chat_no_commands')}</div>
              )}
              {slashCommands.map((entry, index) => {
                const selected = index === slashResultIndex;
                const description = slashMenuLabel(entry);
                return (
                  <button
                    id={`slash-command-result-${index}`}
                    data-slash-index={index}
                    className="slash-command-row"
                    key={entry.name}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    title={`${slashCommandText(entry.name)}${entry.argument_hint ? ` ${entry.argument_hint}` : ''}\n${description}`}
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => setSlashResultIndex(index)}
                    onFocus={() => setSlashResultIndex(index)}
                    onClick={() => chooseSlashCommand(entry.name)}
                  >
                    <CommandIcon command={entry.name} size={32} />
                    <span className="slash-command-copy">
                      <span className="slash-command-heading">
                        <span className="slash-command-name">{entry.name}</span>
                        {entry.argument_hint ? <span className="slash-command-argument mono">{entry.argument_hint}</span> : null}
                      </span>
                      <span className="slash-command-description">{description}</span>
                      <span className="slash-command-placement" data-placement={slashMessagePlacement(entry)}>{tr(`slash_placement_${slashMessagePlacement(entry)}`)}</span>
                    </span>
                    <kbd className="slash-command-complete" aria-hidden="true">↵</kbd>
                  </button>
                );
              })}
            </div>
            <div id="slash-command-hint" className="slash-command-footer">
              <span><kbd>↑</kbd><kbd>↓</kbd> {tr('desktop_chat_navigate')}</span>
              <span><kbd>↵</kbd><kbd>Tab</kbd> {tr('desktop_chat_complete')}</span>
              <span><kbd>esc</kbd> {tr('common_close')}</span>
            </div>
          </div>
        )}
        <div ref={fileControl}>
          {fileMenuOpen && <MentionMenu
            entries={mentionEntries} selectedIndex={fileResultIndex} query={filePicker?.query ?? ''}
            filesOnly={filePicker?.view === 'files'} searchInput={fileSearchInput}
            status={fileSearchStatus} truncated={fileResultsTruncated}
            onQuery={(query) => setFilePicker((current) => current ? { ...current, query } : current)}
            onSelectIndex={setFileResultIndex} onChoose={chooseMention} onKeyDown={filePickerKeyDown}
            onClose={dismissMentions} onBack={() => setFilePicker((current) => current ? { ...current, view: 'all', query: '' } : current)}
          />}
        </div>
        {voiceState === 'listening' && !flowMode ? (
          <DictationRecorderBar
            audio={audio}
            turnAction={canStop ? stopTurnButton : undefined}
            onCancel={() => { void cancelStandardListening(); }}
            onFinish={() => { void finishStandardListening(); }}
          />
        ) : (
        <ComposerToolbar>
          <input ref={imageFileInput} type="file" multiple onChange={(event) => { void addFiles(event.target.files ? [...event.target.files] : []); event.currentTarget.value = ''; }} style={{ display: 'none' }} />
          <button ref={fileButton} type="button" disabled={!ready} className="composer-icon-action" aria-label={tr('desktop_add_context')} aria-expanded={fileMenuOpen} title={tr('desktop_add_context_shortcut')} onMouseDown={savePromptSelection} onClick={openFileMenu} style={{ ...composerIconStyle(t), width: 40, height: 40 }}><Icon name="plus" size={21} color={t.text2} stroke={1.7} /></button>
          {bridge.desktop.planActive && <button type="button" disabled={!ready || bridge.running}
            aria-label={tr('common_close') + ' ' + tr('desktop_chat_permission_plan')}
            onClick={() => void bridge.setPlanMode(false).catch(error => notifySendFailure(String(error)))}
            style={{ ...composerPillStyle(t, true), color: t.accent, background: t.accentBg }}>
            <Icon name="plan" size={18} /><span>{tr('desktop_chat_permission_plan_short')}</span><Icon name="x" size={13} />
          </button>}
          <ComposerPickers bridge={bridge} ready={ready} modelControlReady={modelControlReady} menus={menus}
            onOpenProviderSettings={onOpenProviderSettings}
            onTrigger={() => { setSlashQuery(null); activeSlashRange.current = null; }}
            permissionExtras={
              !bridge.desktop.planActive && proactivity && (proactivity.opt_in_available || proactivity.opted_in) && (
                <div role="group" aria-label={tr('desktop_chat_proactivity')} style={{ marginTop: 7, paddingTop: 8, borderTop: `1px solid ${t.border}` }}>
                  <div style={{ padding: '2px 9px 6px', display: 'flex', alignItems: 'baseline', gap: 9 }}>
                    <strong style={{ color: t.text, fontSize: 12.5, fontWeight: 650 }}>{tr('desktop_chat_proactivity')}</strong>
                    <span style={{ marginLeft: 'auto', color: t.text4, fontSize: 10.5 }}>{tr('chat_agent_primary_status')}</span>
                  </div>
                  {!proactivity.opted_in && proactivity.opt_in_available ? (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => invoke(() => bridge.initializeProactivity(true))}
                      style={{ width: '100%', padding: '8px 9px', border: 0, borderRadius: 8, background: 'transparent', color: t.text, textAlign: 'left', cursor: 'pointer', font: 'inherit', fontSize: 12.5 }}
                    >{tr('desktop_chat_proactivity_enable')}</button>
                  ) : proactivity.opted_in ? (
                    <>
                      {proactivity.selector_gate ? (
                        <div style={{ display: 'flex', gap: 4, padding: '0 7px 5px' }}>
                          {(['ask', 'default', 'proactive'] as const).map((level) => {
                            const selected = proactivity.level === level;
                            const label = level === 'ask' ? tr('desktop_chat_permission_ask_short') : level === 'default' ? tr('settings_badge_default') : tr('desktop_chat_proactive');
                            return (
                              <button
                                key={level}
                                type="button"
                                role="menuitemradio"
                                aria-checked={selected}
                                onClick={() => { if (!selected) invoke(() => bridge.setProactivityLevel(level)); }}
                                style={{ flex: 1, padding: '6px 4px', border: `1px solid ${selected ? t.borderStrong : t.border}`, borderRadius: 7, background: selected ? t.surfaceActive : 'transparent', color: selected ? t.text : t.text2, cursor: 'pointer', font: 'inherit', fontSize: 11.5, fontWeight: selected ? 620 : 500 }}
                              >{label}</button>
                            );
                          })}
                        </div>
                      ) : (
                        <div style={{ padding: '4px 9px 7px', color: t.text3, fontSize: 11.5 }}>{tr('desktop_chat_proactivity_unavailable')}</div>
                      )}
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => invoke(() => bridge.initializeProactivity(false))}
                        style={{ width: '100%', padding: '6px 9px', border: 0, borderRadius: 8, background: 'transparent', color: t.text3, textAlign: 'left', cursor: 'pointer', font: 'inherit', fontSize: 11.5 }}
                      >{tr('desktop_chat_proactivity_off')}</button>
                    </>
                  ) : (
                    <div style={{ padding: '4px 9px 7px', color: t.text3, fontSize: 11.5 }}>{tr('desktop_chat_proactivity_unavailable')}</div>
                  )}
                </div>
              )
            }>
            <div style={{ flex: 1 }} />

            <ContextWindow key={activeSessionId ?? 'new-session'}
              usage={bridge.sessionLoading ? null : bridge.usage}
              capacity={currentModelDetail?.context_budget?.effective_input_budget ?? undefined} />
          </ComposerPickers>
          {!sideChat && inputAudioGate.visible && (
          <button type="button" disabled={(!ready && canDictate) || flowMode || botSpeaking} className="composer-icon-action" aria-label={voiceState === 'listening' && !flowMode ? tr('desktop_chat_stop_recording') : tr('desktop_chat_start_recording')} title={voiceState === 'unsupported' ? tr('desktop_chat_voice_unavailable') : voiceState === 'denied' ? tr('desktop_chat_microphone_denied') : tr('composer_record')} onClick={toggleStandardVoice} style={{ ...composerPrimaryActionStyle(t, (ready || !canDictate) && !flowMode), color: voiceState === 'listening' && !flowMode ? t.accent : voiceState === 'denied' ? t.danger : t.text }}><Icon name="mic" size={18} color="currentColor" stroke={voiceState === 'listening' && !flowMode ? 2.1 : 1.8} /></button>
          )}
          {bot && botAudio && replyKey && activeSessionId &&
            <BotSpeechTools key={replyKey} api={botAudio.speech} name={bot.name} record={startDesktopTeamVoice}
              raw={{ request: command => botAudio.request(activeSessionId, command), listen: botAudio.listen }}
              call={{ bridge, environment: () => replyEnv.current() }}
              disabled={!ready || botSpeaking || flowMode || voiceState === 'listening'}
              insert={body => {
                const editor = input.current;
                if (!editor || activeAudioSessionId.current !== activeSessionId) return;
                editor.append(document.createTextNode((richPromptSnapshot(editor).text ? '\n' : '') + body));
                syncPromptState();
                editor.focus();
              }} />}
          {audio && !botSpeaking && chatTarget && ready && !flowMode && !canStop && !hasPrompt && voiceState !== 'listening' &&
            <RecordedTurnButton audio={audio} chat key={JSON.stringify([chatTarget, recordingTarget])} target={chatTarget}
              review={recordingReview} directory={bridge.bootstrap?.providerAccountSnapshot}
              alternate={recordingTarget?.isolated ? recordingTarget : undefined}
              onSend={(turn, question, source) => {
                if (turn.isolated) { void startFlowMode(turn); return; }
                const label = [tr('audio_recorded_message'), question].filter(Boolean).join(' · ');
                const tracked = bridge.sendTrackedPrompt(label, [], [], [], { recording: { ...turn, question } });
                if (!tracked) { setAudioGuidance(audioSetupGuidance('unavailable')); return; }
                replyPlayer.current?.track(tracked, source);
                void tracked.queued.catch(() => setAudioGuidance(audioSetupGuidance('unavailable')));
              }} />}
          {audio && !botSpeaking && recordingTarget && !(chatTarget && recordingTarget.isolated) && ready && !flowMode && !canStop && !hasPrompt && voiceState !== 'listening' &&
            <RecordedTurnButton audio={audio} key={JSON.stringify(recordingTarget)}
              review={recordingReview} directory={bridge.bootstrap?.providerAccountSnapshot}
              target={recordingTarget} onSend={turn => void startFlowMode(turn)} />}
          {!sideChat && (!bot || flowMode) && conversationAudioGate.visible && !canStop && !hasPrompt && <button
            type="button"
            disabled={!ready && canStartAudio(conversationAudioGate) && !flowMode}
            className="composer-icon-action"
            aria-label={flowMode ? tr('voice_close_flow_mode_a11y') : tr('composer_flow_mode')}
            aria-pressed={flowMode}
            title={flowMode ? tr('voice_close_flow_mode_a11y') : tr('composer_flow_mode')}
            onClick={toggleFlowMode}
            style={{ ...composerPrimaryActionStyle(t, ready || !canStartAudio(conversationAudioGate) || flowMode), color: flowMode ? t.accent : t.text }}
          >
            <Icon name="waveform" size={18} color="currentColor" stroke={2.15} />
          </button>}
          <div className="composer-submit-actions" style={!canStop && !hasPrompt ? { display: 'none' } : undefined}>
            <span className="composer-stop-presence" data-visible={canStop && !hasPrompt} aria-hidden={!canStop || hasPrompt}>
              {stopTurnButton}
            </span>
            <span className="composer-send-presence" data-visible={hasPrompt} aria-hidden={!hasPrompt}>
              <button
                type="button"
                className="composer-submit-button"
                disabled={!canSubmit || !hasPrompt || (flowMode && !canTypeDuringFlow)}
                tabIndex={hasPrompt ? 0 : -1}
                onClick={() => { void submit(); }}
                aria-label={bridge.running ? tr('desktop_send_pending') : sideChat ? tr('desktop_navigation_send_side') : tr('desktop_send_prompt')}
                title={bridge.running ? tr('desktop_send_as_pending') : tr('desktop_send_prompt')}
              ><ComposerActionIcon action="send" /></button>
            </span>
          </div>
        </ComposerToolbar>
        )}
      </ComposerSurface>
    </div>
  );
}

function composerIconStyle(t: ReturnType<typeof useT>): CSSProperties {
  return { display: 'grid', placeItems: 'center', border: 0, borderRadius: 99, background: 'transparent', color: t.text2, cursor: 'pointer', opacity: 1 };
}

function composerPrimaryActionStyle(t: ReturnType<typeof useT>, enabled: boolean): CSSProperties {
  return { width: 40, height: 40, flex: '0 0 40px', borderRadius: '50%', border: 0, background: 'transparent', color: t.text2, display: 'grid', placeItems: 'center', cursor: enabled ? 'pointer' : 'not-allowed', opacity: enabled ? 1 : .62 };
}

function composerPillStyle(t: ReturnType<typeof useT>, active: boolean): CSSProperties {
  return { display: 'inline-flex', alignItems: 'center', gap: 6, minHeight: 40, padding: '0 9px', border: 0, borderRadius: 9, background: active ? t.surfaceHover : 'transparent', cursor: 'pointer', font: 'inherit', fontSize: 12.5, fontWeight: 500 };
}

/** How far a composer menu floats above the control it belongs to. */
const COMPOSER_MENU_LIFT = 9;

function composerMenuStyle(t: ReturnType<typeof useT>, side: 'left' | 'right'): CSSProperties {
  return { position: 'absolute', bottom: `calc(100% + ${COMPOSER_MENU_LIFT}px)`, [side]: 0, zIndex: 20, width: 286, padding: 7, borderRadius: 12, border: `0.5px solid ${t.borderStrong}`, background: t.surface, boxShadow: '0 16px 40px rgba(0,0,0,.22)', animation: 'fade-in .15s ease' };
}

/**
 * A submenu's section title.
 *
 * Drilled down over the menu, the title is the only way BACK to it, so there it
 * is a control; beside the menu the rows it would return to are already on
 * screen and a back button is noise.
 */
function modelPickerSubmenuHeading(
  t: ReturnType<typeof useT>,
  label: string,
  padding: string,
  placement: ModelPickerSubmenuPlacement,
  onBack: () => void,
): ReactNode {
  if (placement.right !== 0) {
    return <div style={{ flexShrink: 0, padding, color: t.text3, fontSize: 12, fontWeight: 600 }}>{label}</div>;
  }
  return (
    <button
      type="button"
      onClick={onBack}
      aria-label={tr('desktop_chat_back_model_settings', label)}
      style={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 5, width: '100%', padding, border: 0, background: 'transparent', color: t.text3, font: 'inherit', fontSize: 12, fontWeight: 600, textAlign: 'left', cursor: 'pointer' }}
    >
      <Icon name="chevronL" size={13} color="currentColor" stroke={2} />
      <span>{label}</span>
    </button>
  );
}

/**
 * A model-picker submenu, positioned against the model CONTROL rather than
 * against the menu it belongs to. Both are right-aligned to the same control,
 * so the offsets below are plain border-box arithmetic — nesting the submenu
 * inside the menu would measure them from its padding box instead, which is
 * how {@link modelPickerSubmenuPlacement}'s width budget and the rendered gap
 * would drift apart.
 */
function modelPickerSubmenuStyle(t: ReturnType<typeof useT>, placement: ModelPickerSubmenuPlacement): CSSProperties {
  const bottom = placement.right === 0
    // Drilled down over the menu: share its bottom edge so it cannot peek out.
    ? COMPOSER_MENU_LIFT
    : COMPOSER_MENU_LIFT + MODEL_PICKER_SUBMENU_GAP;
  return { position: 'absolute', right: placement.right, bottom: `calc(100% + ${bottom}px)`, zIndex: 21, width: placement.width, padding: 8, borderRadius: 12, border: `0.5px solid ${t.borderStrong}`, background: t.surface, boxShadow: '0 16px 40px rgba(0,0,0,.22)', animation: 'fade-in .15s ease' };
}

function speedOptionStyle(t: ReturnType<typeof useT>, active: boolean, disabled: boolean): CSSProperties {
  return { display: 'flex', alignItems: 'center', gap: 9, width: '100%', minHeight: 54, padding: '7px 10px', border: 0, borderRadius: 7, background: active ? t.surfaceActive : 'transparent', color: disabled ? t.text4 : t.text, textAlign: 'left', cursor: disabled ? 'not-allowed' : 'pointer', font: 'inherit', opacity: disabled ? .65 : 1 };
}

export function BetaTasks({ bridge, onClose }: { bridge: UseBridge; onClose(): void }) {
  const t = useT();
  const tasks = orderedTasks(bridge.desktop);
  const [selected, setSelected] = useState<string | null>(null);
  useEffect(() => { invoke(bridge.refreshTasks); }, [bridge.refreshTasks]);
  const output = selected ? bridge.desktop.taskOutput[selected] : undefined;
  return (
    <aside style={{ width: 330, flexShrink: 0, borderLeft: `0.5px solid ${t.border}`, background: t.sidebarBg, display: 'flex', flexDirection: 'column' }}>
      <div style={{ height: 52, display: 'flex', alignItems: 'center', padding: '0 12px 0 15px', borderBottom: `0.5px solid ${t.border}` }}>
        <span style={{ flex: 1, fontSize: 12.5, fontWeight: 650, color: t.text }}>{tr('desktop_chat_background_tasks')}</span>
        <Button onClick={() => invoke(bridge.refreshTasks)} title={tr('desktop_chat_refresh_tasks')}><Icon name="git" size={13} /></Button>
        <button type="button" onClick={onClose} aria-label={tr('desktop_chat_close_tasks')} style={{ marginLeft: 6, border: 0, background: 'transparent', color: t.text3, cursor: 'pointer' }}><Icon name="x" size={14} /></button>
      </div>
      <div style={{ flex: 1, overflow: 'auto', padding: 9 }}>
        {tasks.length === 0 ? <div style={{ padding: 18, color: t.text4, fontSize: 11.5 }}>{tr('desktop_chat_no_tasks')}</div> : tasks.map((task) => {
          const running = task.status.type === 'running';
          const selectedTask = selected === task.task_id;
          const color = task.status.type === 'completed'
            ? t.ok
            : task.status.type === 'failed'
              ? t.danger
              : running ? t.accent : t.text3;
          return (
            <div
              key={task.task_id}
              className="background-task-row"
              data-status={task.status.type}
              data-selected={selectedTask ? 'true' : undefined}
              style={{
                '--task-label-color': t.text,
                '--task-description-color': t.text3,
                '--task-focus-color': color === t.danger ? t.danger : t.text,
                '--sweep-base': t.text3,
                '--sweep-highlight': t.text,
              } as CSSProperties}
            >
              <button type="button" className="background-task-row-main" onClick={() => { setSelected(task.task_id); invoke(() => bridge.taskOutput(task.task_id)); }}>
                <span className="background-task-row-heading">
                  <span aria-hidden="true" style={{ width: 7, height: 7, borderRadius: 99, background: color, flexShrink: 0 }} />
                  <strong style={{ fontSize: 11.5 }}>{task.task_type}</strong>
                  <span className={running ? 'running-sweep' : undefined} style={{ marginLeft: 'auto', color, fontSize: 10 }}>{tr(({ pending: 'chat_plan_state_pending', running: 'chat_status_running', completed: 'chat_status_completed', failed: 'chat_status_failed', cancelled: 'chat_status_cancelled', killed: 'chat_run_status_cancelled' } as Record<string, string>)[task.status.type] ?? task.status.type)}</span>
                </span>
                <span className={running ? 'background-task-row-description running-sweep' : 'background-task-row-description'}>{task.description}</span>
              </button>
              {running && <button type="button" className="background-task-stop" onClick={() => invoke(() => bridge.stopTask(task.task_id))}>{tr('desktop_chat_stop_task')}</button>}
            </div>
          );
        })}
        {output && <pre className="mono" style={{ marginTop: 10, padding: 10, borderRadius: 8, border: `0.5px solid ${t.border}`, background: t.windowBg, color: t.text2, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 10.5, lineHeight: 1.55 }}>{output.content || tr('desktop_chat_no_output')}{output.truncated ? `\n\n${tr('desktop_chat_output_truncated', output.totalLines)}` : ''}</pre>}
      </div>
    </aside>
  );
}

export { ErrorBanner } from './ErrorBanner';

export function useComposerMenus() {
  const [modelOpen, setModelOpen] = useState(false);
  const [modelSubmenu, setModelSubmenu] = useState<ModelPickerSubmenu>(null);
  const [permissionOpen, setPermissionOpen] = useState(false);
  return { modelOpen, setModelOpen, modelSubmenu, setModelSubmenu, permissionOpen, setPermissionOpen };
}

export type ComposerPickerBridge = Pick<UseBridge, 'desktop' | 'bootstrap' | 'providerAccountsRefreshing' |
  'refreshModelPicker' | 'setModel' | 'setPermissionMode' | 'setReasoningSelection'> & Partial<Pick<UseBridge, 'setFastMode'>>;

export function ComposerPickers({ bridge, ready, modelControlReady, menus, onOpenProviderSettings, onTrigger, children, permissionExtras }: {
  bridge: ComposerPickerBridge;
  ready: boolean;
  modelControlReady: boolean;
  menus: ReturnType<typeof useComposerMenus>;
  onOpenProviderSettings(providerId: string, model: string, restoreFocus: () => void): void;
  onTrigger?(): void;
  children: ReactNode;
  permissionExtras?: ReactNode;
}) {
  const t = useT();
  const pickerId = useId();
  const { modelOpen, setModelOpen, modelSubmenu, setModelSubmenu, permissionOpen, setPermissionOpen } = menus;
  const [modelQuery, setModelQuery] = useState('');
  const [submenuBounds, setSubmenuBounds] = useState<ModelPickerSubmenuBounds | null>(null);
  const permissionControl = useRef<HTMLDivElement>(null);
  const permissionButton = useRef<HTMLButtonElement>(null);
  const modelControl = useRef<HTMLDivElement>(null);
  const modelTrigger = useRef<HTMLButtonElement>(null);
  const modelSearchInput = useRef<HTMLInputElement>(null);
  const modelPickerVisibility = bridge.bootstrap?.settings.modelPickerVisibility;
  const visibleModelReferences = useMemo(
    () => filterVisibleModelReferences(
      [...new Set([...bridge.desktop.models, ...(bridge.bootstrap?.providerAccountSnapshot?.modelAvailability ?? []).filter(row => row.eligibleAccountIds.length > 0).map(row => `${row.executionBindingId}/${row.modelId}`)])],
      bridge.desktop.providerModelCatalog,
      modelPickerVisibility,
      bridge.bootstrap?.providerAccountSnapshot?.modelAvailability,
    ),
    [bridge.desktop.models, bridge.desktop.providerModelCatalog, modelPickerVisibility, bridge.bootstrap?.providerAccountSnapshot],
  );
  const modelGroups = useMemo(
    () => conversationModelGroups(visibleModelReferences, bridge.desktop.currentModel, bridge.bootstrap?.providerAccountSnapshot),
    [visibleModelReferences, bridge.desktop.currentModel, bridge.bootstrap?.providerAccountSnapshot],
  );
  const modelDetailsByReference = useMemo(
    () => indexModelDetails(bridge.desktop.modelDetails),
    [bridge.desktop.modelDetails],
  );
  const filteredModelGroups = useMemo(
    () => filterModelGroups(modelGroups, modelQuery, modelDetailsByReference),
    [modelDetailsByReference, modelGroups, modelQuery],
  );
  const currentModelDetail = modelDetailsByReference.get(bridge.desktop.currentModel ?? '');
  const currentModelProvider = modelReference(bridge.desktop.currentModel ?? '').providerId;
  const fastModeAvailable = !!bridge.setFastMode && currentModelProvider === 'anthropic'
    && modelSupportsFastMode(currentModelDetail);
  const pickerSubmenus: readonly ModelPickerSection[] = fastModeAvailable
    ? ['model', 'effort', 'speed']
    : ['model', 'effort'];
  // Both submenu sizes are resolved here so the panels and their headings agree
  // on whether they are beside the menu or drilled down over it.
  const modelListPlacement = modelPickerSubmenuPlacement(390, submenuBounds);
  const optionListPlacement = modelPickerSubmenuPlacement(300, submenuBounds);
  const reasoningControls = bridge.desktop.conversationControls?.reasoning;
  const reasoningOptions = (reasoningControls?.spec.options ?? []).filter(
    ({ selection }) => selection.type !== 'automatic' && selection.type !== 'disabled',
  );
  const selectedReasoning = reasoningControls?.effective ?? reasoningControls?.requested;
  const modelAvailability = bridge.bootstrap?.providerAccountSnapshot?.modelAvailability;
  const permissionModes = permissionModeOptions();
  const permissionMode = permissionModes.find((mode) => mode.id === bridge.desktop.permissionMode) ?? {
    label: tr('desktop_chat_permission_existing'), shortLabel: tr('desktop_chat_permission_existing'), icon: 'lock', danger: false,
  };
  useEffect(() => {
    if (modelControlReady) return;
    setModelOpen(false);
    setModelSubmenu(null);
  }, [modelControlReady]);

  useEffect(() => {
    if (!modelOpen) return;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (modelControl.current?.contains(event.target as Node)) return;
      setModelOpen(false);
      setModelSubmenu(null);
    };
    document.addEventListener('pointerdown', closeOnOutsidePointer);
    return () => document.removeEventListener('pointerdown', closeOnOutsidePointer);
  }, [modelOpen]);

  useEffect(() => {
    if (modelOpen && modelSubmenu === 'model') {
      modelSearchInput.current?.focus();
      return;
    }
    setModelQuery('');
  }, [modelOpen, modelSubmenu]);

  // How much room a submenu has to fly out into. The composer dock spans the
  // clipping `.desktop-workspace-upper` box exactly, so its left edge IS the
  // boundary; falling back to the window keeps a dock-less host (the fixtures)
  // measuring something real rather than nothing.
  useLayoutEffect(() => {
    if (!modelOpen || !modelSubmenu) {
      setSubmenuBounds(null);
      return;
    }
    const measure = () => {
      const control = modelControl.current;
      if (!control) return;
      const dock = control.closest('.desktop-composer-dock, .side-chat-panel');
      setSubmenuBounds({
        anchorRight: control.getBoundingClientRect().right,
        boundaryLeft: dock ? dock.getBoundingClientRect().left : 0,
      });
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [modelOpen, modelSubmenu]);
  // The same self-healing the slash menu has, over everything this picker
  // shows. The catalog and the reasoning controls are otherwise asked for
  // exactly once per connection, so a reply lost to a restart (Codex activation
  // restarts the engine mid-connection) left the picker empty, and its Effort
  // row dead, with nothing able to ask again.
  useEffect(() => {
    if (!modelOpen) return;
    void bridge.refreshModelPicker().catch(() => undefined);
  }, [bridge.refreshModelPicker, modelOpen]);
  useEffect(() => {
    if (!permissionOpen) return;
    const pointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !permissionControl.current?.contains(event.target)) {
        setPermissionOpen(false);
      }
    };
    const keyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setPermissionOpen(false);
      permissionButton.current?.focus();
    };
    document.addEventListener('pointerdown', pointerDown);
    document.addEventListener('keydown', keyDown);
    return () => {
      document.removeEventListener('pointerdown', pointerDown);
      document.removeEventListener('keydown', keyDown);
    };
  }, [permissionOpen]);
  return <>
    <div className="composer-permission-control" ref={permissionControl} style={{ position: 'relative' }}>
      <button
        ref={permissionButton}
        type="button"
        disabled={!ready}
        aria-haspopup="menu"
        aria-expanded={permissionOpen}
        aria-label={tr('desktop_chat_permission_label', permissionMode.label)}
        title={tr('desktop_change_permissions')}
        onMouseDown={onTrigger}
        onClick={() => { setPermissionOpen((open) => !open); setModelOpen(false); setModelSubmenu(null); }}
        style={{
          ...composerPillStyle(t, permissionOpen),
          color: permissionMode.danger ? t.danger : t.text2,
          background: permissionOpen ? t.surfaceActive : permissionMode.danger ? `color-mix(in oklab, ${t.danger} 9%, transparent)` : 'transparent',
        }}
      >
        <Icon name={permissionMode.icon} size={18} color="currentColor" stroke={1.65} />
        <span>{permissionMode.shortLabel}</span>
        <Icon name="chevron" size={12} color="currentColor" stroke={1.8} />
      </button>
      {ready && permissionOpen && (
        <div
          style={{ ...composerMenuStyle(t, 'left'), width: 480, maxWidth: 'min(480px, calc(100vw - 44px))', maxHeight: 'min(470px, calc(100vh - 150px))', overflowY: 'auto', padding: 9 }}
          role="menu"
          aria-label={tr('desktop_permission_modes')}
        >
          <div style={{ padding: '4px 9px 8px', display: 'flex', alignItems: 'baseline', gap: 9 }}>
            <strong style={{ color: t.text, fontSize: 12.5, fontWeight: 650 }}>{tr('desktop_chat_approval_question')}</strong>
            <span style={{ marginLeft: 'auto', color: t.text4, fontSize: 10.5 }}>{tr('chat_agent_primary_status')}</span>
          </div>
          <div role="group" aria-label={tr('desktop_permission_modes')} style={{
            '--composer-permission-ink': t.text2,
            '--composer-permission-muted': t.text3,
            '--composer-permission-hover': t.surfaceHover,
            '--composer-permission-selected': t.accentBg,
            '--composer-permission-accent': t.accent,
            '--composer-permission-danger': t.danger,
          } as CSSProperties}>
            {permissionModes.map((mode) => {
              const selected = mode.id === bridge.desktop.permissionMode;
              return <PermissionMenuChoice key={mode.id} selected={selected} danger={mode.danger}
                disabled={bridge.desktop.conversationControls?.permission?.options?.some(option => option.mode === mode.id && !option.available)}
                label={mode.label} description={mode.description}
                icon={<Icon name={mode.icon} size={19} stroke={1.65} />}
                check={<Icon name="check" size={16} stroke={2.2} />}
                onClick={() => {
                  if (!selected) invoke(() => bridge.setPermissionMode(mode.id));
                  setPermissionOpen(false);
                }} />;
            })}
          </div>
          {permissionExtras}
        </div>
      )}
    </div>
    {children}
    <div ref={modelControl} className="composer-model-control" style={{ position: 'relative', minWidth: 0 }}>
      <button
        ref={modelTrigger}
        type="button"
        // NOT disabled on an empty catalog. Empty means "the list has not
        // arrived", not "there is nothing to pick" — the engine always
        // lists at least the current model — and disabling on it turned a
        // lost reply into a control the user could never reach again. The
        // menu below asks for the catalog when it opens, so the empty case
        // is a panel that fills in rather than a dead pill.
        disabled={!modelControlReady}
        aria-haspopup="menu"
        aria-expanded={modelOpen}
        aria-label={tr(fastModeAvailable && bridge.desktop.fastMode ? 'desktop_chat_fast_model_label' : 'desktop_chat_model_label', activeModelLabel(bridge.desktop.currentModel, bridge.desktop.currentModelSource), reasoningSelectionLabel(selectedReasoning))}
        onMouseDown={onTrigger}
        onClick={() => { setModelOpen((open) => !open); setModelSubmenu(null); setPermissionOpen(false); }}
        style={{ ...composerPillStyle(t, modelOpen), maxWidth: '100%', width: '100%', color: t.text }}
      >
        {fastModeAvailable && <Icon name="bolt" size={18} color={t.text} stroke={2.1} />}
        {fastModeAvailable && bridge.desktop.fastMode && <span style={{ color: t.accent, fontSize: 11.5, fontWeight: 700 }}>{tr('desktop_chat_fast')}</span>}
        {fastModeAvailable && bridge.desktop.fastMode && <span style={{ color: t.text4 }}>·</span>}
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{activeModelLabel(bridge.desktop.currentModel, bridge.desktop.currentModelSource)}</span>
        <span style={{ color: t.text4 }}>·</span>
        <span style={{ color: t.text3, fontSize: 11.5 }}>{reasoningSelectionLabel(selectedReasoning)}</span>
        <Icon name="chevron" size={14} color={t.text3} />
      </button>
      {modelControlReady && modelOpen && (
        <>
        <div
          style={{
            ...composerMenuStyle(t, 'right'),
            width: MODEL_PICKER_MENU_WIDTH,
            maxWidth: `min(${MODEL_PICKER_MENU_WIDTH}px, calc(100vw - 44px))`,
            padding: 8,
          }}
          role="menu"
          aria-label={tr('desktop_chat_model_settings')}
        >
          {pickerSubmenus.map((submenu) => {
            const labels = { model: tr('session_details_model'), effort: tr('composer_effort'), speed: tr('desktop_chat_speed') };
            const values = {
              model: activeModelLabel(bridge.desktop.currentModel, bridge.desktop.currentModelSource),
              effort: reasoningSelectionLabel(selectedReasoning),
              speed: fastModeAvailable && bridge.desktop.fastMode ? tr('desktop_chat_fast') : tr('desktop_chat_standard'),
            };
            const disabled = submenu === 'effort' && !reasoningControls;
            return (
              <button
                key={submenu}
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={modelSubmenu === submenu}
                disabled={disabled}
                onClick={() => setModelSubmenu((current) => current === submenu ? null : submenu)}
                style={{
                  display: 'flex', alignItems: 'center', gap: 12, width: '100%', minHeight: 42,
                  padding: '7px 9px', border: 0, borderRadius: 8, background: modelSubmenu === submenu ? t.surfaceHover : 'transparent',
                  color: disabled ? t.text4 : t.text, textAlign: 'left', cursor: disabled ? 'not-allowed' : 'pointer', font: 'inherit',
                }}
                onMouseEnter={(event) => { if (modelSubmenu !== submenu && !disabled) event.currentTarget.style.background = t.surfaceHover; }}
                onMouseLeave={(event) => { if (modelSubmenu !== submenu) event.currentTarget.style.background = 'transparent'; }}
              >
                <span style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: 520 }}>{labels[submenu]}</span>
                <span style={{ maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: disabled ? t.text4 : t.text3, fontSize: 12.5 }}>{values[submenu]}</span>
                <Icon name="chevronR" size={14} color={disabled ? t.text4 : t.text3} stroke={1.8} />
              </button>
            );
          })}
        </div>

        {modelSubmenu === 'model' && (
          <div style={{ ...modelPickerSubmenuStyle(t, modelListPlacement), maxHeight: 'min(500px, calc(100vh - 140px))', overflow: 'hidden', display: 'flex', flexDirection: 'column' }} role="menu" aria-label={tr('desktop_available_models')}>
            {modelPickerSubmenuHeading(t, tr('session_details_model'), '5px 10px 7px', modelListPlacement, () => setModelSubmenu(null))}
            <div style={{ position: 'relative', flexShrink: 0, margin: '0 3px 7px' }}>
              <span aria-hidden="true" style={{ position: 'absolute', left: 10, top: '50%', display: 'grid', placeItems: 'center', transform: 'translateY(-50%)', pointerEvents: 'none' }}>
                <Icon name="search" size={14} color={t.text4} stroke={1.8} />
              </span>
              <input
                ref={modelSearchInput}
                type="text"
                value={modelQuery}
                aria-label={tr('composer_search_models_description')}
                placeholder={tr('composer_search_models_description')}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => setModelQuery(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key !== 'Escape') return;
                  event.preventDefault();
                  event.stopPropagation();
                  if (modelQuery) setModelQuery('');
                  else setModelSubmenu(null);
                }}
                style={{ width: '100%', height: 34, padding: '0 32px 0 31px', border: `0.5px solid ${t.borderStrong}`, borderRadius: 8, outline: 'none', background: t.surfaceActive, color: t.text, font: 'inherit', fontSize: 12.5 }}
                onFocus={(event) => { event.currentTarget.style.borderColor = t.text; }}
                onBlur={(event) => { event.currentTarget.style.borderColor = t.borderStrong; }}
              />
              {modelQuery && (
                <button type="button" aria-label={tr('desktop_chat_clear_model_search')} onClick={() => { setModelQuery(''); modelSearchInput.current?.focus(); }} style={{ position: 'absolute', right: 5, top: '50%', display: 'grid', width: 24, height: 24, padding: 0, placeItems: 'center', transform: 'translateY(-50%)', border: 0, borderRadius: 6, background: 'transparent', color: t.text3, cursor: 'pointer' }}>
                  <Icon name="x" size={12} color={t.text3} stroke={1.9} />
                </button>
              )}
            </div>
            <div style={{ flex: '1 1 auto', minHeight: 0, overflowY: 'auto', padding: '0 3px 3px', scrollbarGutter: 'stable' }}>
              {filteredModelGroups.map((group, groupIndex) => {
                const providerHeadingId = `${pickerId}-model-provider-${group.providerId ?? 'other'}`;
                return (
                  <section key={group.providerId ?? 'unqualified'} aria-labelledby={providerHeadingId} style={groupIndex === 0 ? undefined : { marginTop: 5, paddingTop: 5, borderTop: `0.5px solid ${t.border}` }}>
                    <div id={providerHeadingId} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', padding: '7px 10px 5px', color: t.text3, fontSize: 10.5, fontWeight: 700, letterSpacing: '.08em', textTransform: 'uppercase' }}>
                      {group.providerLabel}
                    </div>
                    {(group.providerId === 'openai' ? [{ label: null, models: group.models }]
                      : modelBillingGroups(group, modelDetailsByReference, modelAvailability)).map((billingGroup, billingIndex) => (
                      <div key={billingGroup.label ?? 'all'} style={billingIndex === 0 ? undefined : { marginTop: 4, paddingTop: 4, borderTop: `0.5px solid ${t.border}` }}>
                        {billingGroup.label && <div style={{ padding: '5px 10px 3px', color: t.text4, fontSize: 9.5, fontWeight: 700, letterSpacing: '.06em', textTransform: 'uppercase' }}>{billingGroup.label === 'subscription' ? tr('provider_accounts_subscription') : billingGroup.label === 'api_key' ? tr('provider_accounts_key') : billingGroup.label}</div>}
                        {billingGroup.models.map((entry) => {
                          const active = entry.reference === bridge.desktop.currentModel || (group.providerId === 'openai'
                            && ['openai', 'openai-chatgpt'].includes(currentModelProvider ?? '')
                            && entry.requestModel === modelReference(bridge.desktop.currentModel ?? '').requestModel);
                          const entryDetail = modelDetailsByReference.get(entry.reference);
                          const entrySupportsFastMode = entry.providerId === 'anthropic'
                            && modelSupportsFastMode(entryDetail);
                          const awaitingAvailability = bridge.providerAccountsRefreshing && !accountModelAvailability(entry.reference, modelAvailability);
                          const selection = resolveModelSelection(entry.reference, awaitingAvailability ? undefined : modelAvailability);
                          const unavailable = selection.kind === 'loading';
                          const requiresConnection = selection.kind === 'connect';
                          return (
                            <button key={entry.reference} type="button" role="menuitemradio" aria-checked={active} disabled={unavailable} aria-disabled={unavailable} title={unavailable ? tr('desktop_chat_checking_provider') : requiresConnection ? tr('desktop_chat_connect_provider', providerById(selection.providerId)?.label ?? selection.providerId) : entry.requestModel} onClick={() => {
                              if (selection.kind === 'loading') return;
                              setModelOpen(false);
                              setModelSubmenu(null);
                              if (selection.kind === 'connect') onOpenProviderSettings(selection.providerId, entry.reference, () => modelTrigger.current?.focus());
                              else if (entry.providerId !== 'openai' || currentModelProvider === 'openai'
                                  || window.confirm(tr('session_account_confirm_body'))) invoke(() => bridge.setModel(entry.reference));
                            }} style={{ display: 'flex', alignItems: 'center', gap: 9, width: '100%', minHeight: 40, padding: '7px 10px', border: 0, borderRadius: 7, background: active ? t.surfaceActive : 'transparent', color: unavailable ? t.text4 : requiresConnection ? t.text2 : t.text, textAlign: 'left', cursor: unavailable ? 'wait' : 'pointer', font: 'inherit', fontSize: 12.5, opacity: unavailable ? .68 : 1 }} onMouseEnter={(event) => { if (!active && !unavailable) event.currentTarget.style.background = t.surfaceHover; }} onMouseLeave={(event) => { if (!active && !unavailable) event.currentTarget.style.background = 'transparent'; }}>
                              {unavailable ? <span className="beta-spinner" aria-hidden="true" style={{ width: 11, height: 11, borderWidth: 1.5, color: t.text4 }} /> : requiresConnection ? <Icon name="lock" size={14} color={t.warn} /> : entrySupportsFastMode && <Icon name="bolt" size={14} color={active ? t.text : t.text3} />}
                              <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: active ? 650 : 500 }}>{modelDisplayLabel(entry, modelDetailsByReference)}</span>
                              {active && <Icon name="check" size={14} color={t.text} stroke={2.2} />}
                            </button>
                          );
                        })}
                      </div>
                    ))}
                  </section>
                );
              })}
              {filteredModelGroups.length === 0 && (
                <div role="status" style={{ padding: '28px 16px 30px', color: t.text4, fontSize: 12, textAlign: 'center' }}>
                  {modelQuery.trim()
                    ? tr('desktop_chat_no_models_query', modelQuery.trim())
                    : visibleModelReferences.length === 0
                      ? tr('desktop_chat_no_visible_models')
                      : tr('desktop_chat_no_filtered_models')}
                </div>
              )}
            </div>
          </div>
        )}

        {modelSubmenu === 'effort' && (
          <div style={{ ...modelPickerSubmenuStyle(t, optionListPlacement), maxHeight: 'min(430px, calc(100vh - 140px))', overflow: 'hidden' }} role="menu" aria-label={tr('desktop_reasoning_effort')}>
            {modelPickerSubmenuHeading(t, tr('composer_effort'), '5px 10px 8px', optionListPlacement, () => setModelSubmenu(null))}
            {reasoningOptions.length > 0 ? reasoningOptions.map((option) => {
              const active = reasoningSelectionKey(option.selection) === reasoningSelectionKey(selectedReasoning ?? { type: 'automatic' });
              const disabled = reasoningControls?.spec.editable === false;
              return (
                <button key={reasoningSelectionKey(option.selection)} type="button" role="menuitemradio" aria-checked={active} disabled={disabled} onClick={() => invoke(() => bridge.setReasoningSelection(option.selection))} style={{ display: 'flex', alignItems: 'center', gap: 9, width: '100%', minHeight: 40, padding: '7px 10px', border: 0, borderRadius: 7, background: active ? t.surfaceActive : 'transparent', color: disabled ? t.text4 : t.text, textAlign: 'left', cursor: disabled ? 'not-allowed' : 'pointer', font: 'inherit', fontSize: 12.5, opacity: disabled ? .65 : 1 }} onMouseEnter={(event) => { if (!active && !disabled) event.currentTarget.style.background = t.surfaceHover; }} onMouseLeave={(event) => { if (!active && !disabled) event.currentTarget.style.background = 'transparent'; }}>
                  <span style={{ flex: 1 }}>{reasoningSelectionLabel(option.selection)}</span>
                  {active && <Icon name="check" size={14} color={t.text} stroke={2.2} />}
                </button>
              );
            }) : <div style={{ padding: '5px 10px 10px', color: t.text4, fontSize: 11.5 }}>{tr('desktop_chat_effort_unavailable')}</div>}
          </div>
        )}

        {modelSubmenu === 'speed' && fastModeAvailable && (
          <div style={{ ...modelPickerSubmenuStyle(t, optionListPlacement), maxHeight: 'min(300px, calc(100vh - 140px))', overflow: 'hidden' }} role="menu" aria-label={tr('desktop_speed')}>
            {modelPickerSubmenuHeading(t, tr('desktop_chat_speed'), '5px 10px 8px', optionListPlacement, () => setModelSubmenu(null))}
            <button type="button" role="menuitemradio" aria-checked={!bridge.desktop.fastMode || !fastModeAvailable} disabled={!modelControlReady} onClick={() => invoke(() => bridge.setFastMode!(false))} style={speedOptionStyle(t, !bridge.desktop.fastMode || !fastModeAvailable, !modelControlReady)}>
              <span style={{ flex: 1 }}><span style={{ display: 'block', fontSize: 13, fontWeight: 540 }}>{tr('desktop_chat_standard')}</span><span style={{ display: 'block', marginTop: 2, color: t.text3, fontSize: 11.5 }}>{tr('desktop_chat_default_speed')}</span></span>
              {(!bridge.desktop.fastMode || !fastModeAvailable) && <Icon name="check" size={16} color={t.text} stroke={2.2} />}
            </button>
            {fastModeAvailable && <button type="button" role="menuitemradio" aria-checked={bridge.desktop.fastMode} disabled={!modelControlReady} onClick={() => invoke(() => bridge.setFastMode!(true))} style={speedOptionStyle(t, bridge.desktop.fastMode, !modelControlReady)}>
              <span style={{ flex: 1 }}><span style={{ display: 'block', fontSize: 13, fontWeight: 540 }}>{tr('desktop_chat_fast')}</span><span style={{ display: 'block', marginTop: 2, color: t.text3, fontSize: 11.5 }}>{tr('desktop_chat_fast_description')}</span></span>
              {bridge.desktop.fastMode && <Icon name="check" size={16} color={t.text} stroke={2.2} />}
            </button>}
          </div>
        )}
        </>
      )}
    </div>
  </>;
}
