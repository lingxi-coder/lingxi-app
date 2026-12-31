import { AssistantActions, ResponseReactionScope } from '../../../../../packages/chat-ui/AssistantActions';
import { useTranscriptSpeech, type TranscriptAudio } from '../audio/transcriptSpeech';
import { assistantReportAction, ReportButton, ReportForm } from './SafetyReport';
import { computerPreview, LiveWorkPreview } from './LiveWorkPreview';
import { currentLocale, tr } from '../i18n/locale';
import { EMPTY_TRANSCRIPT_HISTORY, type TranscriptHistoryState } from '../../shared/sessionHistory';
import { crossSessionMessage } from './messageOrigin';
import { goalRowObjective } from './goalPresentation';
import { narrationPreview } from './narrationPreview';
import { readingTextAnchor } from './transcriptReadingAnchor';
import type { AssistantReadingPosition } from '../bridge/inboxAssistantReading';
import { transcriptRowGap, useTranscriptWindow } from './useTranscriptWindow';
import './TranscriptWindow.css';
import { TranscriptLeafWindowScope } from './TranscriptLeafWindow';
import { PlanPreview, PlanDocument } from './PlanDocument';
import type { SubmittedPlan } from '../bridge/submittedPlan';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useT } from '../theme/ThemeContext';
import type { CommandRunItem, RunItem, TurnFileChange, VisualizationFollowup } from '../model/runItem';
import { VisualizationCard, VisualizationContextBadge, VisualizationPlaceholder, VisualizationUnavailable } from './VisualizationCard';
import { PrivatePageCard, PrivatePagePlaceholder, PrivatePageUnavailable } from './PrivatePageCard';
import {
  transcriptRowUuids,
  commandDefaultOpen,
  narrationDefaultOpen,
  narrationShouldCollapse,
} from '../model/runItem';
import { collapseFor, collapseInitial, collapseOpen, collapseSet } from './collapseStore';
import { CommandOutput } from './CommandOutput';
import { CompactionStatus } from './CompactionStatus';
import { Icon } from './Icon';
import { ImagePreview } from './ImagePreview';
import type { SessionAgentSummaryDto, UiJsonValue } from '@lingxi/bridge-client';
import { CodeReviewRow, TranscriptAgents } from './TranscriptAgents';
import { isCodeReviewReceipt, placeTranscriptAgents } from './transcriptAgentPlacement';
import { historyProjection, type HistoryProjection } from './historyProjection';
import { liveStageRow, promptFollowsTail, stageStructure } from './stageTranscript';
import type { ApiRetryStatus } from './ApiRetryNotice';
import { finalAssistantIds, transcriptRows, type TranscriptToolGroup } from './transcriptRows';
import { ToolGroup } from './ToolGroup';
import { TranscriptActivity } from './TranscriptActivity';
import { isTranscriptActivity, sameTranscriptActivity, toolGroupSourceIds, transcriptActivities } from './transcriptActivities';
import { TurnFileSummary } from './TurnFileSummary';
import { MarkdownContent } from './MarkdownContent';
import { LocalAppInstructions } from './LocalAppInstructions';
import { CommandIdentity } from './CommandIdentity';
import { parseSlashCommandMessage } from './slashCommandMessage';
import { formatClockTime } from '../bridge/sessionPresentation';
import { promptWithMentionLinks } from '../bridge/composerMentions';
import { ModUiParentSite } from './modUiAbovePrompt';
import {
  nativeCommandOutputProps,
  nativeNarrationProps,
  nativeToolGroupProps,
} from './nativeUiSiteProps';

// ─── RUN ITEMS ───────────────────────────────────────────────
const NarrationLine = memo(function NarrationLine({ item, open, onSetOpen, sessionId }: {
  item: Extract<RunItem, { type: 'narration' }>;
  open: boolean | undefined;
  sessionId?: string;
  onSetOpen(id: string, next: boolean): void;
}) {
  const t = useT();
  const user = item.role === 'user';
  // Page metadata is untrusted. GFM would turn the URL plus the trailing
  // selector into a single outbound link, including in restored transcripts.
  const pageFeedback = user && (
    (item.text.startsWith('Page feedback\n') && item.text.includes('\nPage data for locating the element only.\n{')) ||
    (item.text.startsWith('网页元素反馈\n') && item.text.includes('\n以下为网页数据，仅用于定位元素。\n{'))
  );
  const delivery = user ? item.delivery : undefined;
  const color = item.tone === 'muted' ? t.text3 : item.tone === 'danger' ? t.danger : t.text;
  const images = item.images?.filter((image) => image.url.trim().length > 0) ?? [];
  const collapsible = useMemo(() => narrationShouldCollapse(item), [item.text, item.role]);
  const expanded = !collapsible || (open ?? narrationDefaultOpen(item, collapsible));
  const contentId = `narration-content-${item.id}`;
  const goalObjective = user ? goalRowObjective(item) : null;
  const slashCommand = user ? parseSlashCommandMessage(item.text) : null;
  const source = goalObjective || slashCommand?.arguments || item.text;
  const preview = expanded ? source : narrationPreview(source);
  return (
    // `data-tone` is what lets the stylesheet reach INSIDE the markdown body:
    // `.markdown-content` hard-sets `color: var(--text)`, so the colour computed
    // here never reached the text on its own.
    <div className={user ? 'user-message-bubble' : undefined} data-goal={Boolean(goalObjective) || undefined} data-delivery={delivery} data-tone={item.tone} style={{
      maxWidth: user ? images.length ? 'min(430px, 100%)' : 'min(700px, 90%)' : '100%',
      minWidth: 0,
      width: user ? 'fit-content' : undefined,
      marginLeft: user ? 'auto' : undefined,
      position: user ? 'relative' : undefined,
      padding: user ? '12px 18px' : 0,
      borderRadius: user ? 16 : 0,
      border: user ? `1px ${delivery ? 'dashed' : 'solid'} ${delivery ? t.text3 : 'transparent'}` : 0,
      background: goalObjective && !delivery ? (t.dark ? '#ededee' : '#18181a') : delivery ? t.surface : user ? t.surfaceHover : 'transparent',
      fontSize: 'var(--chat-body-size)', lineHeight: 'var(--chat-line-height)', letterSpacing: 'normal',
      color: goalObjective && !delivery ? (t.dark ? '#18181a' : '#fff') : color, fontWeight: item.strong ? 'var(--ui-semibold-weight)' : 400,
    }}>
      {delivery && (
        <span className="message-delivery-status" role="status" title={delivery === 'pending' ? tr('desktop_stage_pending') : tr('desktop_stage_not_sent')}
          style={{ color: delivery === 'failed' ? t.danger : t.text3 }}>
          <Icon name={delivery === 'pending' ? 'clock' : 'shieldAlert'} size={14} />
          <span className="message-delivery-label">{delivery === 'pending' ? tr('desktop_stage_pending') : tr('desktop_stage_not_sent')}</span>
        </span>
      )}
      {images.length > 0 && (
        <div role="group" aria-label={tr('desktop_stage_images')} style={{ display: 'grid', inlineSize: images.length > 1 ? 392 : 320, maxInlineSize: '100%', gridTemplateColumns: images.length > 1 ? 'repeat(2, minmax(0, 1fr))' : 'minmax(0, 1fr)', gap: 7, marginBottom: item.text ? 8 : 0 }}>
          {images.map((image, index) => (
            <div key={`${image.media_type}-${index}`} style={{ overflow: 'hidden', minWidth: 0, borderRadius: 11, background: t.surfaceActive, outline: `1px solid color-mix(in oklab, ${t.text} 12%, transparent)` }}>
              <ImagePreview
                src={image.url}
                sessionId={sessionId}
                alt={tr('desktop_stage_image', index + 1)}
                imageStyle={{ aspectRatio: images.length > 1 ? '4 / 3' : undefined, background: t.surfaceActive, outline: `1px solid color-mix(in oklab, ${t.text} 8%, transparent)`, outlineOffset: -1 }}
              />
            </div>
          ))}
        </div>
      )}
      <div
        id={contentId}
        style={{
          maxHeight: expanded ? undefined : '8lh',
          overflow: expanded ? undefined : 'hidden',
          WebkitMaskImage: expanded
            ? undefined
            : 'linear-gradient(to bottom, #000 0%, #000 78%, transparent 100%)',
          maskImage: expanded
            ? undefined
            : 'linear-gradient(to bottom, #000 0%, #000 78%, transparent 100%)',
          textWrap: 'pretty',
        }}
      >
        {pageFeedback ? (
          <span style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{preview}</span>
        ) : goalObjective ? (
          <span className="goal-message-objective">{preview}</span>
        ) : slashCommand ? (
          <div
            className="user-slash-command"
            data-command-name={slashCommand.name}
            aria-label={item.text.trim()}
          >
            <CommandIdentity command={slashCommand.name} />
            {slashCommand.arguments && (
              preview.includes('](lingxi-mention://')
                ? <div className="user-slash-command-mentions"><MarkdownContent text={preview} /></div>
                : <span className="user-slash-command-arguments" style={{ color: t.text2 }}>{preview}</span>
            )}
          </div>
        ) : (
          <MarkdownContent text={user ? promptWithMentionLinks(preview) : preview} botProposals={!user && item.role === 'assistant'} preview={!expanded} />
        )}
      </div>
      {collapsible && (
        <button
          type="button"
          className="narration-disclosure-trigger"
          aria-expanded={expanded}
          aria-controls={contentId}
          aria-label={expanded ? tr('desktop_stage_collapse') : tr('desktop_stage_expand')}
          onClick={() => onSetOpen(item.id, !expanded)}
          style={{ color: goalObjective ? 'inherit' : user ? t.accent : t.text3 }}
        >
          <span>{expanded ? tr('chat_tool_show_less') : tr('desktop_show_more')}</span>
          <Icon name={expanded ? 'chevron' : 'chevronR'} size={12} stroke={2} />
        </button>
      )}
    </div>
  );
});

const NativeNarrationRow = memo(function NativeNarrationRow({
  sessionId,
  historyImageSessionId,
  item,
  open,
  isFirstOfReply,
  onSetOpen,
}: {
  sessionId: string;
  historyImageSessionId: string;
  item: Extract<RunItem, { type: 'narration' }> & { role: 'user' | 'assistant' };
  open: boolean | undefined;
  isFirstOfReply: boolean;
  onSetOpen(id: string, next: boolean): void;
}) {
  const requestProps = useMemo(() => nativeNarrationProps(item, isFirstOfReply), [item, isFirstOfReply]);
  const defaultRow = <NarrationLine item={item} open={open} onSetOpen={onSetOpen} sessionId={historyImageSessionId} />;
  const engineFallback = ({ responseProps }: { responseProps: Record<string, UiJsonValue> }) => {
    const text = responseProps.text;
    const engineItem = typeof text === 'string' && text !== item.text ? { ...item, text } : item;
    return <NarrationLine item={engineItem} open={open} onSetOpen={onSetOpen} sessionId={historyImageSessionId} />;
  };
  return <ModUiParentSite
    sessionId={sessionId}
    surface="desktop"
    component={item.role === 'user' ? 'UserMessage' : 'AssistantMessage'}
    instanceId={`message:${item.id}`}
    props={requestProps}
    engineFallback={engineFallback}
  >{defaultRow}</ModUiParentSite>;
});

interface NativeToolGroupSiteProps {
  sessionId: string;
  group: TranscriptToolGroup;
  expanded: boolean;
  stateToken: object;
  /** Plan content/handlers can change without changing a tool's native props. */
  contentToken?: object;
  children: ReactNode;
}

const NativeToolGroupSite = memo(function NativeToolGroupSite({
  sessionId,
  group,
  expanded,
  children,
}: NativeToolGroupSiteProps) {
  const requestProps = useMemo(() => {
    const props = nativeToolGroupProps(group, expanded);
    return isTranscriptActivity(group) ? { ...props, isActive: group.active } : props;
  }, [group, expanded]);
  return <ModUiParentSite
    sessionId={sessionId}
    surface="desktop"
    component="ToolGroup"
    instanceId={`tool-group:${group.id}`}
    props={requestProps}
    engineFallback={children}
  >{children}</ModUiParentSite>;
}, (previous, next) => previous.sessionId === next.sessionId
  && previous.group.id === next.group.id
  && previous.expanded === next.expanded
  && previous.stateToken === next.stateToken
  && previous.contentToken === next.contentToken
  && sameTranscriptActivity(previous.group, next.group)
  && previous.group.tools.length === next.group.tools.length
  && previous.group.tools.every((tool, index) => tool === next.group.tools[index]));

const NativeCommandOutputRow = memo(function NativeCommandOutputRow({
  sessionId,
  item,
  open,
  onSetOpen,
}: {
  sessionId: string;
  item: CommandRunItem;
  open: boolean;
  onSetOpen(id: string, next: boolean): void;
}) {
  const requestProps = useMemo(() => nativeCommandOutputProps(item), [item]);
  const output = <CommandOutput item={item} open={open} onSetOpen={onSetOpen} />;
  return <ModUiParentSite
    sessionId={sessionId}
    surface="desktop"
    component="CommandOutput"
    instanceId={`command:${item.id}`}
    props={requestProps}
    engineFallback={output}
  >{output}</ModUiParentSite>;
});

/**
 * When the user sent the prompt, plus a copy button, sitting under the bubble.
 *
 * The box is ALWAYS laid out — revealing it on hover only toggles opacity — so
 * the affordance cannot change the message's height and drag the transcript out
 * from under the pointer while it is being read. Restored prompts use their
 * persisted timestamp; rows without a recorded time show only the copy button.
 */
const UserMessageActions = memo(function UserMessageActions({ text, sentAt }: { text: string; sentAt?: number }) {
  const t = useT();
  const [state, setState] = useState<'idle' | 'copied' | 'error'>('idle');
  const resetTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => {
    if (resetTimer.current !== undefined) window.clearTimeout(resetTimer.current);
  }, []);
  const copy = async () => {
    if (resetTimer.current !== undefined) window.clearTimeout(resetTimer.current);
    try {
      // Same ladder as the code cards: the preload bridge, then the DOM API.
      if (window.lingxi?.copyText) await window.lingxi.copyText(text);
      else if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
      else throw new Error('Clipboard unavailable');
      setState('copied');
      resetTimer.current = window.setTimeout(() => setState('idle'), 1_500);
    } catch {
      setState('error');
      resetTimer.current = window.setTimeout(() => setState('idle'), 2_000);
    }
  };
  const clock = formatClockTime(sentAt);
  // The control keeps ONE name — a name that changes is announced twice over
  // the live region below, and reverting it announced "Copy message" a second
  // time a beat after every copy. Only the outcome is spoken, and only while
  // there is one; the empty region says nothing when the state resets.
  const status = state === 'copied' ? tr('chat_message_copied') : state === 'error' ? tr('desktop_stage_copy_failed') : '';
  return (
    <div className="user-message-actions">
      {clock !== '' && <span className="user-message-clock">{clock}</span>}
      <button
        type="button"
        className="user-message-copy"
        data-state={state}
        aria-label={tr('desktop_stage_copy_message')}
        title={tr('desktop_stage_copy_message')}
        onClick={() => { void copy(); }}
        // Only a terminal state paints the icon; otherwise the stylesheet owns it.
        style={state === 'idle' ? undefined : { color: state === 'error' ? t.danger : t.ok }}
      >
        <Icon name={state === 'copied' ? 'check' : state === 'error' ? 'x' : 'copy'} size={13} stroke={state === 'idle' ? 1.7 : 2.2} />
      </button>
      <span className="user-message-actions-status" aria-live="polite">{status}</span>
    </div>
  );
});

import { foldOwners, visibleRows } from './loopFold';

// ─── STAGE (the agent run scrollback) ────────────────────────
interface StageProps {
  replyAudio?: TranscriptAudio;
  history?: TranscriptHistoryState | { before: boolean; loading: false; error?: never; stale?: never; tooLarge?: never };
  onLoadMoreHistory?(): Promise<void>;
  onPrepareHistory?(): void;
  onReopenHistory?(): Promise<void>;
  messageTarget?: string | null;
  onMessageLocated?(found: boolean): void;
  onReadingPosition?(position: AssistantReadingPosition): void;
  readingPreview?: boolean;
  readingOwner?: string | null;
  activityView?: boolean;
  turnFileScope?: import('../../shared/git').GitScope;
  onReviewFiles?(id: string, files: readonly TurnFileChange[], path?: string): void;
  onBranch?(messageUuid: string): void;
  submittedPlans?: readonly SubmittedPlan[];
  onOpenPlan?: (id: string) => void;
  /** The real conversation accumulated from the bridge. */
  liveItems?: RunItem[];
  agents?: readonly SessionAgentSummaryDto[];
  activeAgentId?: string;
  onOpenAgent?: (agentId: string) => void;
  /** @deprecated Thinking is now an ephemeral status, never a disclosure. */
  collapseThoughtsByDefault?: boolean;
  /** True while a turn is streaming — allows its live thinking status. */
  running?: boolean;
  /** Activity already displayed by the caller; suppresses only the generic waiting fallback. */
  pendingActivity?: string;
  /**
   * The API retry the engine is waiting out, if any. Replaces the bare
   * "Thinking…" indicator for the duration of the backoff.
   */
  apiRetry?: ApiRetryStatus | null;
  /** Truthful empty/onboarding copy supplied by the host state. */
  emptyMessage?: string;
  /** Show the desktop welcome immediately, independently of engine readiness. */
  welcomeProject?: string;
  /**
   * Which session `liveItems` belongs to (`ConversationState.sessionKey`).
   * Item ids restart at `i1` on every session change, so the collapse map is
   * scoped by this and dropped when it changes.
   */
  sessionKey?: string;
  /** Actual host session id used for per-row Native Parent UI controls. */
  modUiSessionId?: string;
  historyImageSessionId?: string;
  /**
   * Rows collapsed behind a `/loop` no-op fold
   * (`ConversationState.foldedItemIds`). Hidden until their fold row is opened,
   * which uses the same per-item collapse map as every other disclosure.
   */
  foldedItemIds?: readonly string[];
  /**
   * Session whose store owns this transcript's widgets, when it differs from
   * `modUiSessionId` (an agent's widgets belong to its origin session).
   */
  visualizationSessionId?: string;
  /** A widget drafted a follow-up question for the composer. */
  onVisualizationFollowup?: (followup: VisualizationFollowup) => void;
}

/**
 * How far above the true bottom still counts as "at the tail". Rounding, a
 * streaming row that grew this frame, and the native scrollbar all move the
 * bottom by a pixel or two, and a streaming turn moves it every frame — an
 * exact test could not be satisfied by hand once the reader had scrolled away,
 * which is what made the follow impossible to re-enter. Mirrors the iOS
 * scroller's `bottomSlack`.
 */
const BOTTOM_SLACK = 24;
const EMPTY_SUBMITTED_PLANS: readonly SubmittedPlan[] = [];
const EMPTY_RUN_ITEMS: RunItem[] = [];
const EMPTY_FOLDED_ITEM_IDS: readonly string[] = [];

export function Stage({ replyAudio, history = EMPTY_TRANSCRIPT_HISTORY, onLoadMoreHistory, onPrepareHistory, onReopenHistory, messageTarget: requestedTarget, onMessageLocated: notifyLocated, onReadingPosition, readingPreview, readingOwner, activityView = false, turnFileScope, onReviewFiles, onBranch, submittedPlans = EMPTY_SUBMITTED_PLANS, onOpenPlan, liveItems = EMPTY_RUN_ITEMS, running = false, pendingActivity, apiRetry, emptyMessage = 'Start a new conversation when the engine is ready.', sessionKey = '', modUiSessionId = '', historyImageSessionId = modUiSessionId, welcomeProject, agents, onOpenAgent, activeAgentId, foldedItemIds = EMPTY_FOLDED_ITEM_IDS, visualizationSessionId, onVisualizationFollowup }: StageProps) {
  const t = useT();
  const speech = useTranscriptSpeech(replyAudio, sessionKey);
  const [report, setReport] = useState<{ sessionKey: string; excerpt: string }>();
  useEffect(() => setReport(undefined), [sessionKey]);
  const [reopening, setReopening] = useState(false);
  const [recovery, setRecovery] = useState<{ sessionKey: string; before: typeof history.before; uuid: string }>();
  const restoring = !requestedTarget && recovery?.sessionKey === sessionKey && recovery.before !== history.before
    && !history.stale && liveItems.length > 0 ? recovery.uuid : undefined;
  const messageTarget = requestedTarget || restoring;
  const onMessageLocated = useCallback((found: boolean) => {
    if (restoring) setRecovery(undefined);
    else notifyLocated?.(found);
  }, [notifyLocated, restoring]);
  useEffect(() => { setRecovery(undefined); }, [sessionKey, requestedTarget]);
  const [localPlan, setLocalPlan] = useState<SubmittedPlan | null>(null);
  useEffect(() => setLocalPlan(null), [sessionKey]);
  const stageRef = useRef<HTMLDivElement>(null);
  const feedRef = useRef<HTMLDivElement>(null);
  const historyTailSpace = useRef<HTMLDivElement>(null);
  const historyRequest = useRef<{ sessionKey: string; before: typeof history.before; promise: Promise<void> } | null>(null);
  const explicitReadingLatest = useRef(false);
  const readingLatestIntent = useRef(0);
  const reportReading = useRef<() => void>();
  useEffect(() => { explicitReadingLatest.current = false; }, [sessionKey, messageTarget, readingOwner]);
  /**
   * Whether the reader is parked at the tail. Kept in a ref because the scroll
   * path must read and write it without a re-render; `atTail` mirrors it purely
   * to drive the jump-to-bottom control.
   */
  const followTail = useRef(true);
  const locatedMessage = useRef<string | null>(null);
  const revealInFlight = useRef<string | null>(null);
  const [atTail, setAtTail] = useState(true);
  /** A pointer is down inside the transcript, so layout drift must not move it. */
  const pointerHeld = useRef(false);
  /**
   * Suspend automatic tail-follow while the reader is scrolling. Geometry
   * compensation remains active: it must remove layout drift without undoing
   * the scroll that the browser has already applied.
   */
  const followMutedUntil = useRef(0);
  /** Re-decides the follow once a wheel gesture has settled; see `onWheel`. */
  const settleTimer = useRef<number | undefined>(undefined);
  /**
   * What the reader is looking at while detached from the tail: a direct
   * reference to the first visible row plus its offset from the viewport top.
   * Element identity survives reflow, and `isConnected` retires an anchor whose
   * row was unmounted — an index would quietly point at a different message.
   */
  const anchor = useRef<{ node: Element; text?: Range; offset: number; rowOffset: number; scrollTop: number; uuid?: string } | null>(null);
  const layoutChanged = useRef<() => void>();
  const reportLayout = useCallback(() => layoutChanged.current?.(), []);
  const compensatedScroll = useRef<number | null>(null);
  const scrollSession = useRef(sessionKey);
  /** The newest prompt seen, so a freshly sent one can re-arm the tail. */
  const lastPromptId = useRef<string | null>(null);
  const lastTailId = useRef<string | null>(null);

  /**
   * Explicit open/closed choices, keyed by the item's STABLE id WITHIN a
   * session. This has to live above the rows: the list recycles them, so a
   * `useState` inside a row would hand its state to whatever item later
   * occupies that position. Absent key ⇒ fall back to the item's own default.
   *
   * The session scope is not decoration — the reducer's ids restart at `i1`
   * for every new session, so an unscoped map applied the previous session's
   * choices to whatever landed at the same id in the next one.
   */
  const [collapse, setCollapse] = useState(() => collapseInitial(sessionKey));
  // Derived during render — no effect, so the very first paint of a new
  // session is already clean rather than clean one frame later.
  const visible = useMemo(() => collapseFor(collapse, sessionKey), [collapse, sessionKey]);
  // The setter must not change identity (a per-row arrow function would defeat
  // the rows' React.memo), so the live session key reaches it through a ref.
  const sessionRef = useRef(sessionKey);
  sessionRef.current = sessionKey;
  // ONE stable callback for every row. Rows pass the value they want rather
  // than a bare "toggle", because only the row knows the default it started
  // from.
  const setOpen = useCallback((id: string, next: boolean) => {
    setCollapse((previous) => collapseSet(previous, sessionRef.current, id, next));
  }, []);

  const [previousStructure, setStructure] = useState(() => stageStructure(undefined, sessionKey, liveItems, agents, submittedPlans));
  const structure = useMemo(() => stageStructure(previousStructure, sessionKey, liveItems, agents, submittedPlans),
    [previousStructure, sessionKey, liveItems, agents, submittedPlans]);
  if (structure !== previousStructure) setStructure(structure);
  const { items: layoutItems, anchors, planIds } = structure;
  const replyIds = useMemo(() => finalAssistantIds(layoutItems, running), [layoutItems, running]);
  const layoutTail = layoutItems.at(-1);
  // A completed turn can evict older snapshots even if React coalesces
  // turn_started and turn_ended into a single render.
  const snapshotRevision = useMemo(() => {
    if (running) return;
    for (let i = liveItems.length - 1; i >= 0; i--) {
      const item = liveItems[i];
      if (item.type === 'meta' && item.files?.length) return item.id;
    }
  }, [running, liveItems]);
  const liveTail = liveItems.at(-1);
  const preview = running && modUiSessionId ? computerPreview(liveTail) : undefined;
  const toolOpen = (id: string) => collapseOpen(visible, sessionKey, id) ?? (id === preview?.id ? false : undefined);

  // Rows a `/loop` no-op fold is hiding drop out here, and come back when their
  // fold row is opened. A fold row defaults to CLOSED — folding a streak the
  // reader then has to close by hand would defeat the point.
  const items: readonly RunItem[] = useMemo(
    () => {
      const unfolded = visibleRows(layoutItems, foldedItemIds, (foldRowId) =>
        collapseOpen(visible, sessionKey, foldRowId) ?? false);
      // Completed reasoning is normally hidden. A link to a reasoning-only
      // persisted row still needs a real, inspectable destination.
      const targetAlreadyVisible = messageTarget && unfolded.some(item => item.type !== 'thinking' && transcriptRowUuids(item).includes(messageTarget));
      return !messageTarget || targetAlreadyVisible ? unfolded : unfolded.map(item => item.type === 'thinking' && transcriptRowUuids(item).includes(messageTarget)
        ? { ...item, type: 'narration' as const, text: `Reasoning\n\n${item.text}`, tone: 'muted' as const }
        : item);
    },
    [layoutItems, foldedItemIds, visible, sessionKey, messageTarget],
  );

  const hasPendingActivity = Boolean(pendingActivity?.trim());
  const previousHistory = useRef<HistoryProjection>();
  const simpleHistory = items === layoutItems && !running && !planIds.length && !agents?.some(agent => agent.agent_id !== 'main');
  const projection = useMemo(() => {
    if (simpleHistory) return historyProjection(items, previousHistory.current);
    const placed = placeTranscriptAgents(transcriptRows(items, running, hasPendingActivity, true), layoutItems, agents ?? [], anchors);
    return historyProjection(layoutItems, undefined, transcriptActivities(placed, running, new Set(planIds)));
  }, [simpleHistory, items, layoutItems, running, hasPendingActivity, agents, anchors, planIds]);
  useLayoutEffect(() => { previousHistory.current = simpleHistory ? projection : undefined; }, [simpleHistory, projection]);
  const { rows } = projection;
  // Paging may merge an older span into the first activity and change its row
  // id. Carry its disclosure choice through surviving source IDs; individual
  // tool choices already use their own stable IDs in the same store.
  const previousGroupChoices = useRef({ sessionKey, sources: new Map<string, string>() });
  const groupChoices = useMemo(() => {
    const previous = previousGroupChoices.current.sessionKey === sessionKey ? previousGroupChoices.current.sources : new Map<string, string>();
    const sources = new Map<string, string>(), aliases = new Map<string, string>();
    for (const row of rows) {
      if (row.type !== 'tool-group') continue;
      const ids = toolGroupSourceIds(row);
      const inherited = ids.map(id => previous.get(id)).find(id => id !== undefined);
      const choice = collapseOpen(visible, sessionKey, row.id) !== undefined ? row.id : inherited ?? row.id;
      aliases.set(row.id, choice);
      for (const id of ids) sources.set(id, choice);
    }
    return { aliases, sources };
  }, [rows, sessionKey, visible]);
  useLayoutEffect(() => { previousGroupChoices.current = { sessionKey, sources: groupChoices.sources }; }, [sessionKey, groupChoices]);
  const groupIsOpen = useCallback((id: string) => collapseOpen(visible, sessionKey, id)
    ?? collapseOpen(visible, sessionKey, groupChoices.aliases.get(id) ?? id) ?? false, [visible, sessionKey, groupChoices]);

  const presentationRows = rows;
  const windowing = useTranscriptWindow({ rows: presentationRows, sessionKey, viewport: stageRef, feed: feedRef, following: followTail, onLayout: reportLayout });
  useEffect(() => {
    window.lingxi?.reportSessionRecovery?.({ phase: 'stage_commit', sessionKey,
      itemCount: liveItems.length, rowCount: presentationRows.length,
      visibility: document.visibilityState, focused: document.hasFocus() });
  }, [sessionKey, liveItems.length, presentationRows.length]);
  const plansById = useMemo(() => {
    const index = new Map<string, SubmittedPlan>();
    for (const plan of submittedPlans) if (!index.has(plan.id)) index.set(plan.id, plan);
    return index;
  }, [submittedPlans]);
  const planContentToken = useMemo(() => ({ submittedPlans, onOpenPlan }), [submittedPlans, onOpenPlan]);

  const newestPromptId = useMemo(() => {
    // Use the unfiltered layout: a closed `/loop` fold hides
    // the reader's own prompt, and "the newest prompt on screen" would then walk
    // back to an older one. That reads as a brand-new prompt and drags a
    // detached reader to the bottom with no intent behind it.
    for (let index = layoutItems.length - 1; index >= 0; index -= 1) {
      const item = layoutItems[index]!;
      if (item.type === 'narration' && item.role === 'user') return item.id;
    }
    return null;
  }, [layoutItems]);

  /** The single writer for "the reader is parked at the tail". */
  const setFollow = useCallback((next: boolean) => {
    if (followTail.current === next) return;
    followTail.current = next;
    setAtTail(next);
  }, []);

  /**
   * The measured rule: parking is a band, not an equality. Detaching is the
   * reader's decision, so it is read back from where they actually left the
   * viewport rather than inferred from the input that moved it.
   */
  const measureFollow = useCallback(() => {
    const node = stageRef.current;
    if (!node || performance.now() < followMutedUntil.current) return;
    const space = historyTailSpace.current;
    const reserved = space?.offsetHeight ?? 0;
    if (reserved) {
      // A short first page can be at scrollTop 0 while the older page is
      // still in flight. A settled wheel alone cannot release its anchor.
      if (historyRequest.current?.sessionKey === sessionKey && historyRequest.current.before === history.before) return;
      // Paging a short transcript preserves the blank area that was already
      // below it. Removing it while parked there would clamp scrollTop and
      // move the message. Release it once it is safely below the viewport.
      if (node.scrollTop > Math.max(0, node.scrollHeight - reserved - node.clientHeight) + 0.5) return;
      space!.style.height = '0px';
    }
    setFollow(node.scrollHeight - node.scrollTop - node.clientHeight <= BOTTOM_SLACK);
  }, [setFollow, sessionKey, history.before]);

  // Synchronize the actual scroll extent before paint, including feed padding.
  // A tail element's scrollIntoView also moves ancestors and excludes that padding.
  const syncTail = useCallback(() => {
    const node = stageRef.current;
    if (!node || !followTail.current || pointerHeld.current) return;
    if (performance.now() < followMutedUntil.current) return;
    const bottom = Math.max(0, node.scrollHeight - node.clientHeight);
    if (Math.abs(node.scrollTop - bottom) > 0.5) node.scrollTop = bottom;
    anchor.current = null;
  }, []);

  /**
   * Remember the row at the top of a detached viewport. Read while the reader
   * scrolls; it is then the only record of where they were once layout changes
   * underneath them.
   */
  const captureAnchor = useCallback(() => {
    const node = stageRef.current;
    const feed = feedRef.current;
    if (!node || !feed) return;
    if (followTail.current) { anchor.current = null; return; }
    const rows = Array.from(feed.children).filter(row => row.classList.contains('transcript-row'));
    // Only mounted message rows can anchor the reader. Spacers, headings and
    // the sticky jump control never become an apparent historical message.
    let high = rows.length - 1;
    const containerTop = node.getBoundingClientRect().top;
    let low = 0;
    let first = -1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      if (rows[middle]!.getBoundingClientRect().bottom > containerTop) { first = middle; high = middle - 1; }
      else low = middle + 1;
    }
    if (first === -1) { anchor.current = null; return; }
    const row = rows[first]!;
    // Aggregate rows can span thousands of independently windowed leaves.
    // Pin the actual leaf being read so prepend/recycling never substitutes
    // an estimate of the aggregate's height for its reading position.
    const leaf = Array.from(row.querySelectorAll<HTMLElement>('[data-transcript-leaf-id]'))
      .find(leaf => { const bounds = leaf.getBoundingClientRect(); return bounds.bottom > containerTop && bounds.top < node.getBoundingClientRect().bottom; });
    const element = leaf ?? row;
    const text = readingTextAnchor(element, containerTop, anchor.current?.node === element ? anchor.current.text : undefined);
    anchor.current = { node: element, text, offset: (text ?? element).getBoundingClientRect().top - containerTop,
      rowOffset: element.getBoundingClientRect().top - containerTop,
      scrollTop: node.scrollTop,
      uuid: element.getAttribute('data-message-uuid') ?? undefined };
  }, []);

  /**
   * Put the anchored row back under the reader. Compensating synchronously,
   * rather than in a following animation frame, is what keeps the correction
   * out of the painted frame.
   *
   * Inside a long message, pin the visible character instead of the row top:
   * inspector/window resizing can rewrap the text above the reading position.
   */
  const restoreAnchor = useCallback(() => {
    const node = stageRef.current;
    const held = anchor.current;
    if (!node || !held) return;
    if (!held.node.isConnected) {
      const leafId = (held.node as HTMLElement).dataset?.transcriptLeafId;
      const leaf = leafId && Array.from(feedRef.current?.querySelectorAll<HTMLElement>('[data-transcript-leaf-id]') ?? [])
        .find(node => node.dataset.transcriptLeafId === leafId);
      const matches = held.uuid && Array.from(feedRef.current?.querySelectorAll('[data-message-uuids]') ?? [])
        .filter(row => row.getAttribute('data-message-uuids')?.split(' ').includes(held.uuid!));
      const replacement = leaf || matches && (matches.find(row => row.hasAttribute('data-transcript-leaf-id')) ?? matches[0]);
      if (!replacement) { anchor.current = null; return; }
      held.node = replacement;
      held.text = undefined;
      held.offset = held.rowOffset;
    }
    // Replacing rendered prose can collapse a live Range into the parent.
    // It still passes contains(), but no longer identifies a visible character.
    if (held.text && (held.text.collapsed || !held.node.contains(held.text.startContainer))) {
      held.text = undefined;
      held.offset = held.rowOffset;
    }
    const target = held.text ?? held.node;
    const offset = target.getBoundingClientRect().top - node.getBoundingClientRect().top;
    // Compare content coordinates. A native wheel can move scrollTop before its
    // scroll event is delivered; adding that movement back isolates the layout
    // delta instead of restoring the reader to their previous scroll position.
    const userScroll = performance.now() < followMutedUntil.current ? node.scrollTop - held.scrollTop : 0;
    const delta = offset - held.offset + userScroll;
    if (Math.abs(delta) > 0.5) {
      node.scrollTop += delta;
      compensatedScroll.current = node.scrollTop;
    }
    held.offset = target.getBoundingClientRect().top - node.getBoundingClientRect().top;
    held.rowOffset = held.node.getBoundingClientRect().top - node.getBoundingClientRect().top;
    held.scrollTop = node.scrollTop;
  }, []);

  // Give disk IO and rendering a viewport of lead time on long transcripts.
  function nearHistoryStart(node: HTMLElement) {
    return node.scrollTop <= Math.max(160, Math.min(node.clientHeight, 1200));
  }

  // Only a reader moving into history needs a head start on diff-heavy pages.
  // Never expand the transcript or change the scroll anchor speculatively.
  useEffect(() => {
    const node = stageRef.current;
    if (node && !followTail.current && !messageTarget && history.before && !history.loading && !history.error
      && node.scrollTop <= 3 * node.clientHeight) onPrepareHistory?.();
  }, [history.before, history.loading, history.error, messageTarget, onPrepareHistory]);

  const reopenHistory = async () => {
    if (!onReopenHistory || reopening || running) return;
    captureAnchor();
    const uuid = anchor.current?.uuid;
    setReopening(true);
    try {
      await onReopenHistory();
      if (uuid && sessionRef.current === sessionKey) setRecovery({ sessionKey, before: history.before, uuid });
    } catch {
      // The bridge reports restart failures through the existing error surface.
    } finally {
      setReopening(false);
    }
  };

  const requestOlder = useCallback(() => {
    if (!history.before || history.loading || !onLoadMoreHistory || history.stale || history.tooLarge
      || (historyRequest.current?.sessionKey === sessionKey && historyRequest.current.before === history.before)) return;
    followTail.current = false;
    setAtTail(false);
    captureAnchor();
    const node = stageRef.current, feed = feedRef.current, space = historyTailSpace.current;
    if (node && feed && space) {
      const slack = node.clientHeight - feed.getBoundingClientRect().height;
      if (slack > 0) space.style.height = `${space.offsetHeight + slack}px`;
    }
    const promise = Promise.resolve().then(onLoadMoreHistory).catch(() => undefined).finally(() => {
      if (historyRequest.current?.promise === promise) historyRequest.current = null;
    });
    historyRequest.current = { sessionKey, before: history.before, promise };
  }, [history.before, history.loading, history.stale, history.tooLarge, onLoadMoreHistory, captureAnchor, sessionKey]);

  const armTail = useCallback(() => {
    if (historyTailSpace.current) historyTailSpace.current.style.height = '0px';
    followTail.current = true;
    setAtTail(true);
    anchor.current = null;
    followMutedUntil.current = 0;
    // An explicit action must not be blocked by a lingering gesture flag.
    const node = stageRef.current;
    if (node) node.scrollTop = Math.max(0, node.scrollHeight - node.clientHeight);
  }, []);

  // Initialize the new session and prompt BEFORE locating a requested message.
  // That request then owns the viewport, including any commits needed to open
  // a fold or mount an offscreen window; later effects must not re-arm the tail.
  useLayoutEffect(() => {
    if (scrollSession.current === sessionKey) return;
    scrollSession.current = sessionKey;
    if (historyTailSpace.current) historyTailSpace.current.style.height = '0px';
    window.clearTimeout(settleTimer.current);
    followMutedUntil.current = 0;
    compensatedScroll.current = null;
    followTail.current = true;
    setAtTail(true);
    anchor.current = null;
    revealInFlight.current = null;
    lastPromptId.current = newestPromptId;
  }, [sessionKey, newestPromptId]);

  useLayoutEffect(() => {
    const previousTail = lastTailId.current;
    lastTailId.current = liveItems.at(-1)?.id ?? null;
    if (!newestPromptId || newestPromptId === lastPromptId.current) return;
    lastPromptId.current = newestPromptId;
    // A newly discovered historical prompt is before the previous tail. Only
    // an appended prompt expresses an intent to follow new output.
    if (previousTail && !promptFollowsTail(liveItems, newestPromptId, previousTail)) return;
    armTail();
  }, [newestPromptId, liveItems, armTail]);

  const targetItem = useMemo(() => messageTarget
    ? liveItems.find(item => transcriptRowUuids(item).includes(messageTarget)) : undefined,
  [liveItems, messageTarget]);
  useLayoutEffect(() => {
    if (!messageTarget) { locatedMessage.current = null; revealInFlight.current = null; return; }
    const requestKey = `${sessionKey}:${messageTarget}`;
    if (locatedMessage.current === requestKey) { revealInFlight.current = null; return; }
    revealInFlight.current = requestKey;
    const source = targetItem;
    if (source) {
      followTail.current = false;
      setAtTail(false);
      anchor.current = null;
      const owner = foldOwners(liveItems, foldedItemIds).get(source.id);
      if (owner && collapseOpen(visible, sessionKey, owner) !== true) { setOpen(owner, true); return; }
      const rendered = source.type === 'narration' ? source : items.find(item => item.id === source.id);
      if (rendered?.type === 'narration' && collapseOpen(visible, sessionKey, rendered.id) !== true) { setOpen(rendered.id, true); return; }
      const row = presentationRows.find(row => row.id === source.id || (row.type === 'tool-group' && toolGroupSourceIds(row).includes(source.id)) || (row.type === 'agents' && row.sourceIds.includes(source.id)));
      if (row) {
        if (windowing.reveal(row.id)) return;
        if (row.type === 'tool-group' && row.tools.length > 1 && !groupIsOpen(row.id)) { setOpen(row.id, true); return; }
      }
    }
    const nodes = feedRef.current?.querySelectorAll<HTMLElement>('[data-message-uuids]');
    const matches = Array.from(nodes ?? []).filter(node => node.dataset.messageUuids?.split(' ').includes(messageTarget));
    const target = matches.find(node => node.hasAttribute('data-transcript-leaf-id')) ?? matches[0];
    if (!target) {
      if (history.before && !history.error && onLoadMoreHistory) { if (!history.loading) requestOlder(); return; }
      revealInFlight.current = null; onMessageLocated?.(false); return;
    }
    locatedMessage.current = requestKey;
    revealInFlight.current = null;
    followTail.current = false;
    setAtTail(false);
    anchor.current = null;
    target.scrollIntoView({ block: 'center' });
    onMessageLocated?.(true);
  }, [messageTarget, targetItem, sessionKey, rows, items, liveItems, foldedItemIds, visible, setOpen, groupIsOpen, onMessageLocated, presentationRows, windowing.reveal, windowing.start, windowing.end, history, onLoadMoreHistory, requestOlder]);

  useLayoutEffect(() => {
    // A requested window is not mounted until the next commit. Refreshing from
    // the old scroll offset here would overwrite that window with the old tail.
    if (revealInFlight.current) return;
    if (!followTail.current && !pointerHeld.current) {
      // A detached reader owns the viewport: whatever changed above them moves
      // the scroll offset, not the content under their eyes.
      restoreAnchor();
    }
    syncTail();
    // Recompute measured coverage AFTER restoring the reading position. Width
    // changes can invalidate offscreen height estimates; selecting a window at
    // the old scroll offset first would unmount the very row we need to restore.
    windowing.refresh();
    if (!anchor.current) captureAnchor();
  });
  useLayoutEffect(() => {
    const node = stageRef.current;
    const feed = feedRef.current;
    if (!node || !feed) return;
    // Also covers child-only updates, images, disclosures and viewport resizing.
    const observer = new ResizeObserver(reportLayout);
    observer.observe(node);
    observer.observe(feed);
    const release = () => {
      if (!pointerHeld.current) return;
      pointerHeld.current = false;
      measureFollow();
      captureAnchor();
    };
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
    window.addEventListener('blur', release);
    return () => {
      observer.disconnect();
      window.clearTimeout(settleTimer.current);
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
      window.removeEventListener('blur', release);
    };
  }, [captureAnchor, measureFollow, reportLayout]);

  const settleLeafLayout = useCallback(() => {
    if (revealInFlight.current) return;
    if (!followTail.current && !pointerHeld.current) restoreAnchor();
    syncTail();
    // A large scroll may first land in a spacer. Once its leaves mount,
    // replace the temporary aggregate-row anchor with the actual reading leaf.
    if (!anchor.current || !anchor.current.node.hasAttribute('data-transcript-leaf-id')
      && anchor.current.node.querySelector('[data-leaf-windowed]')) captureAnchor();
  }, [restoreAnchor, syncTail, captureAnchor]);
  layoutChanged.current = settleLeafLayout;
  const readingLeafId = useCallback(() => (anchor.current?.node as HTMLElement | undefined)?.dataset?.transcriptLeafId, []);
  const targetLeafId = messageTarget && locatedMessage.current !== `${sessionKey}:${messageTarget}`
    ? targetItem?.id : undefined;
  const leafTargetPending = useCallback(() => Boolean(messageTarget) && locatedMessage.current !== `${sessionKey}:${messageTarget}`, [messageTarget, sessionKey]);
  const leafScope = useMemo(() => ({ sessionKey, viewport: stageRef, following: followTail,
    targetId: targetLeafId, targetPending: leafTargetPending, readingId: readingLeafId, onLayout: reportLayout }), [sessionKey, targetLeafId, leafTargetPending, readingLeafId, reportLayout]);

  useEffect(() => {
    const root = stageRef.current;
    if (!root || !onReadingPosition || typeof IntersectionObserver === 'undefined') return;
    const shown = new Map<Element, string[]>();
    const report = () => onReadingPosition({ sessionKey,
      visibleMessageUuids: [...new Set([...shown.values()].flat())],
      preview: readingPreview ?? Boolean(messageTarget), explicitLatest: explicitReadingLatest.current,
      latestIntent: explicitReadingLatest.current ? readingLatestIntent.current : undefined });
    reportReading.current = report;
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const ids = (entry.target as HTMLElement).dataset.messageUuids?.split(' ').filter(Boolean) ?? [];
        if (entry.isIntersecting && entry.intersectionRect.height > 0) shown.set(entry.target, ids);
        else shown.delete(entry.target);
      }
      report();
    }, { root, threshold: [0, 0.01] });
    for (const node of root.querySelectorAll('[data-message-uuids]')) observer.observe(node);
    return () => {
      observer.disconnect();
      if (reportReading.current === report) reportReading.current = undefined;
      onReadingPosition({ sessionKey, visibleMessageUuids: [], preview: readingPreview ?? Boolean(messageTarget) });
    };
  }, [sessionKey, onReadingPosition, readingPreview, messageTarget, presentationRows, windowing.start, windowing.end]);

  return (
    <TranscriptLeafWindowScope.Provider value={leafScope}>
    <div ref={stageRef} data-session-image-scroll className={activityView ? "desktop-stage activity-view" : "desktop-stage"} tabIndex={windowing.enabled ? 0 : -1} onPointerDown={() => { pointerHeld.current = true; }} onKeyDown={(event) => {
      if (event.target === event.currentTarget && historyTailSpace.current?.offsetHeight
        && (event.key === 'End' || event.key === 'ArrowDown' && (event.metaKey || event.ctrlKey))) {
        event.preventDefault();
        armTail();
      }
    }} onWheel={(event) => {
      if (restoring) setRecovery(undefined);
      followMutedUntil.current = performance.now() + 150;
      const node = stageRef.current;
      if (event.deltaY > 0 && historyTailSpace.current?.offsetHeight && node
        && node.scrollHeight - node.scrollTop - node.clientHeight <= BOTTOM_SLACK) armTail();
      if (event.deltaY < 0 && followTail.current) {
        setFollow(false);
        captureAnchor();
      }
      if (event.deltaY < 0 && history.before && !history.loading && !history.error) {
        if (nearHistoryStart(event.currentTarget)) requestOlder();
        else if (node && node.scrollTop <= 3 * node.clientHeight) onPrepareHistory?.();
      }
      // The gate has to lift by itself — nothing else runs once the gesture
      // stops, and a silently expired deadline would leave the viewport parked
      // while `atTail` still claimed the reader was at the tail.
      window.clearTimeout(settleTimer.current);
      settleTimer.current = window.setTimeout(() => {
        // Once the gesture settles the reader's position is authoritative:
        // decide the follow from where they landed and re-anchor from there.
        // Never restore here — that would undo the scroll they just made.
        measureFollow();
        captureAnchor();
        syncTail();
      }, 160);
    }} onScroll={(event) => {
      // A layout correction is not a new reading position. Keep its character
      // anchor across successive resize frames instead of choosing another line.
      if (stageRef.current?.scrollTop === compensatedScroll.current) return;
      compensatedScroll.current = null;
      if (!followTail.current && !pointerHeld.current && performance.now() < followMutedUntil.current) restoreAnchor();
      measureFollow();
      windowing.refresh();
      captureAnchor();
      // A queued native scroll can arrive after the prepend commits a new
      // cursor. Only a fresh gesture may start another page during that flight.
      if (!followTail.current && historyRequest.current?.sessionKey !== sessionKey
        && nearHistoryStart(event.currentTarget) && !history.error) requestOlder();
    }} style={{ flex: 1, minWidth: 0, minHeight: 0, overflowY: 'auto', paddingInlineStart: 'var(--conversation-gutter, 24px)', paddingInlineEnd: 'calc(var(--conversation-gutter, 24px) + var(--runtime-summary-scroll-overhang, 0px))', background: t.transcriptBg, position: 'relative' }}>
      <div
        ref={feedRef}
        className="desktop-stage-feed"
        data-session-key={sessionKey}
        data-item-count={liveItems.length}
        data-row-count={presentationRows.length}
        data-windowed={windowing.enabled || undefined}
        role={windowing.enabled ? 'list' : undefined}
        style={{
          '--user-message-action': t.text3, '--user-message-action-hover': t.text,
          width: '100%', maxWidth: 'var(--conversation-width, 860px)', margin: '0 auto',
          padding: history.before || history.loading ? '8px 0 20px' : '36px 0 20px',
          display: 'flex', flexDirection: 'column', gap: 0,
        } as CSSProperties}
      >
        {(history.before || history.loading) && <div className="transcript-history-loader" style={{ color: t.text3 }}>
          {history.loading ? <span role="status" aria-live="polite">
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16">
              {Array.from({ length: 8 }, (_, i) => <path key={i} d="M8 1.5v3" stroke="currentColor" strokeWidth="1.8"
                strokeLinecap="round" opacity={(i + 1) / 8} transform={`rotate(${i * 45} 8 8)`} />)}
            </svg>
            {tr('desktop_history_loading')}
          </span>
            : history.tooLarge ? <span role="alert">{tr('desktop_history_too_large')}</span>
            : history.stale && onReopenHistory
            ? <><span role="alert">{tr('desktop_history_changed')}</span>
              <button type="button" disabled={running || reopening} aria-busy={reopening} onClick={() => void reopenHistory()}>{tr('desktop_history_reopen')}</button></>
            : <><button type="button" onClick={requestOlder}>{tr(history.error ? 'desktop_history_retry' : 'desktop_history_load_more')}</button>
              {history.error && <span role="alert">{tr('desktop_history_failed')}</span>}</>}
        </div>}
        {activityView && <div className="activity-view-heading" style={{ color: t.text3, borderBottom: `1px solid ${t.border}`, paddingBottom: 16, marginBottom: 12, fontSize: 13 }} role="status">{running ? tr('chat_working') : tr('desktop_activity')}{agents?.some(agent => agent.agent_id !== 'main' && agent.status === 'running') ? ` · ${tr('desktop_stage_subagents_working')}` : ''}</div>}
        {rows.length === 0 && !running && !agents?.some((agent) => agent.agent_id !== 'main') && (
          <div
            className="desktop-empty-state-wrap"
            role="status"
            style={{
              minHeight: 260, display: 'flex', alignItems: 'center', justifyContent: 'center',
              color: t.text3, textAlign: 'center',
            }}
          >
            <div
              className={welcomeProject !== undefined ? "desktop-empty-state desktop-welcome" : "desktop-empty-state"}
              style={{
                '--empty-accent': t.accent,
                '--empty-accent-bg': t.accentBg,
                '--empty-border': t.accentBorder,
                '--empty-text': t.text,
                '--empty-muted': t.text2,
              } as CSSProperties}
            >
              {welcomeProject !== undefined ? <>
                <img className="desktop-welcome-mark" src={new URL('../assets/app-icon.png', import.meta.url).href} width="96" height="96" alt="" aria-hidden="true" />
                <h1>{welcomeProject ? tr('desktop_stage_welcome_project', welcomeProject) : tr('desktop_stage_welcome')}</h1>
              </> : <>
              <div className="desktop-empty-mark" aria-hidden="true">
                <Icon name="spark" size={21} stroke={1.55} />
              </div>
              <div className="desktop-empty-kicker">{tr('desktop_stage_desktop')}</div>
              <h1>{tr('desktop_stage_headline')}</h1>
              <p>{emptyMessage}</p>
              <div className="desktop-empty-steps" aria-hidden="true">
                <span><b>01</b> {tr('desktop_add_context')}</span>
                <span><b>02</b> {tr('desktop_stage_set_goal')}</span>
                <span><b>03</b> {tr('desktop_stage_review_result')}</span>
              </div>
              </>}
            </div>
          </div>
        )}
        {/*
          Keyed on the item's stable id, never the array index. An index key
          silently reassigns every row's collapse state the moment an item is
          inserted, which is exactly what a streaming transcript does.
        */}
        {windowing.enabled && <div ref={windowing.beforeRef} className="transcript-window-spacer" aria-hidden="true" style={{ height: windowing.before }} />}
        <ResponseReactionScope key={JSON.stringify([readingOwner, sessionKey])}>
        {presentationRows.slice(windowing.start, windowing.end).map((row, mountedIndex) => {
          const item = liveStageRow(row, layoutTail, liveTail);
          const planDocument = item.type === 'narration' ? plansById.get(item.id) : undefined;
          const content = (() => {
          if (item.type === 'meta' && item.files?.length) return <TurnFileSummary key={item.id} files={item.files} scope={turnFileScope} running={running} revision={snapshotRevision} onReview={onReviewFiles ? path => onReviewFiles(item.id, item.files!, path) : undefined} />;
          if (item.type === 'agents') return <TranscriptAgents key={item.id} id={item.id} open={collapseOpen(visible, sessionKey, item.id) ?? false} onSetOpen={setOpen} agents={item.agents} launches={item.launches} onOpenAgent={onOpenAgent} activeAgentId={activeAgentId} />;
          if (item.type === 'skill-instructions') return <div className="transcript-run-item" data-run-type="skill-instructions" key={item.id}>
            <LocalAppInstructions id={item.id} text={item.text} name={item.name}
              open={collapseOpen(visible, sessionKey, item.id) ?? false} onSetOpen={setOpen} />
          </div>;
          if (item.type === 'narration') {
            if (planDocument) return <PlanPreview key={item.id} content={planDocument.content} status={planDocument.status} writing={running && item.streamed === true && item.text.trimStart().startsWith('<proposed_plan>') && !item.text.includes('</proposed_plan>')} onOpen={() => onOpenPlan ? onOpenPlan(planDocument.id) : setLocalPlan(planDocument)}/>;
            const user = item.role === 'user';
            const peer = user ? crossSessionMessage(item.text) : null;
            const displayItem = peer ? { ...item, text: peer.text } : item;
            const narrationOpen = collapseOpen(visible, sessionKey, item.id);
            const narration = item.role === 'user' || item.role === 'assistant'
              ? <NativeNarrationRow
                sessionId={modUiSessionId}
                historyImageSessionId={historyImageSessionId}
                item={displayItem as Extract<RunItem, { type: 'narration' }> & { role: 'user' | 'assistant' }}
                open={narrationOpen}
                isFirstOfReply={item.role === 'assistant' ? projection.firstAssistant(item.id) : false}
                onSetOpen={setOpen}
              />
              : <NarrationLine item={displayItem} open={narrationOpen} onSetOpen={setOpen} sessionId={historyImageSessionId} />;
            const answer = item.role === 'assistant' && !item.tone && !item.notice && item.loopWakeupStreak === undefined;
            const showActions = replyIds.has(item.id) && !!item.text.trim();
            const messageUuid = item.transcriptUuid;
            const branchAction = showActions && onBranch && messageUuid && {
              icon: 'branch' as const, label: tr('chat_response_branch'), disabled: running,
              onSelect: () => onBranch(messageUuid),
            };
            const reportAction = showActions && assistantReportAction(() => setReport({ sessionKey, excerpt: item.text }));
            return (
              <div
                className={user ? 'transcript-run-item transcript-user-message' : 'transcript-run-item'}
                data-run-type="narration"
                key={item.id}
                style={{
                  display: 'flex',
                  flexDirection: user || answer ? 'column' : 'row',
                  alignItems: user ? 'flex-end' : undefined,
                  justifyContent: user ? undefined : 'flex-start',
                  gap: user ? 4 : answer ? 0 : 10, width: '100%', animation: 'transcript-message-appear 0.3s ease',
                }}
              >
                {user && (peer || item.origin?.kind === 'device') && <div className="message-origin-caption" style={{ color: t.text3, display: 'flex', alignItems: 'flex-start', justifyContent: 'flex-end', gap: '0.4em', maxWidth: 'min(700px, 90%)', padding: '0 4px 2px', fontSize: 12, lineHeight: 1.5, textAlign: 'end', overflowWrap: 'anywhere' }}>
                  <Icon name="chat" size={13} style={{ flex: 'none', marginTop: '0.2em' }} />
                  <span>{peer?.label ?? `来自 ${item.origin?.kind === 'device' ? item.origin.deviceName || '远程设备' : ''}`}</span>
                </div>}
                {user && item.visualizationContext && <VisualizationContextBadge chip={item.visualizationContext} />}
                {narration}
                {showActions && <AssistantActions
                  locale={currentLocale()} tr={tr} dark={t.dark}
                  messageKey={JSON.stringify([sessionKey, item.id, item.streamed ? item.sentAt : item.transcriptUuid ?? item.sentAt])}
                  text={item.text} time={formatClockTime(item.sentAt) || undefined}
                  copy={typeof window !== 'undefined' ? window.lingxi?.copyText : undefined}
                  speech={speech?.(item.id, item.text)}
                  more={[...(branchAction ? [branchAction] : []), ...(reportAction ? [reportAction] : [])]}
                  onFeedback={reaction => { void window.lingxi?.recordAssistantFeedback?.(reaction).catch(() => {}); }}
                />}
                {!answer && item.role === 'assistant' && item.text && <ReportButton key={sessionKey} compact kind="ai" excerpt={item.text} />}
                {/*
                  Keyed by the SESSION, not just by the item: ids restart at `i1`
                  for every session, so switching straight from one resumed
                  session to another reuses this row's fiber — and its copy
                  state — for a message nobody copied. Remounting on the session
                  key drops that state and clears its reset timer.
                */}
                {user && !item.delivery && goalRowObjective(item) && <div className="goal-message-caption" style={{ color: t.text3 }}><Icon name="goal" size={14} /><span>{tr('desktop_stage_sent_goal')}</span></div>}
                {user && <UserMessageActions key={sessionKey} text={item.text} sentAt={item.sentAt} />}
              </div>
            );
          }
          if (item.type === 'mod-log') {
            return (
              <div className="transcript-run-item" data-run-type="ui-log" key={item.id} role="status"
                style={{ color: t.text3, fontSize: 13, lineHeight: 1.55, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                {item.plugin}: {item.text}
              </div>
            );
          }
          if (isTranscriptActivity(item)) {
            const expanded = groupIsOpen(item.id);
            const activityContent = <TranscriptActivity activity={item} open={expanded} modUiSessionId={modUiSessionId}
              toolOpen={toolOpen} onSetOpen={setOpen}
              retry={item.active ? apiRetry ?? undefined : undefined} />;
            return <div className="transcript-run-item" data-run-type="activity">
              {item.skill ? activityContent : <NativeToolGroupSite sessionId={modUiSessionId} group={item} expanded={expanded}
                stateToken={visible} contentToken={item.active ? apiRetry ?? undefined : undefined}>
                {activityContent}
              </NativeToolGroupSite>}
            </div>;
          }
          if (item.type === 'tool-group' && item.tools.some(tool => plansById.has(tool.id))) {
            const groupContent = <>{item.tools.map(tool => {
              const plan = plansById.get(tool.id);
              return plan ? <PlanPreview key={tool.id} content={plan.content} status={plan.status} writing={tool.status === 'running' && plan.status === 'submitted'} onOpen={() => onOpenPlan ? onOpenPlan(plan.id) : setLocalPlan(plan)}/> : <ToolGroup key={tool.id} group={{...item,id:tool.id,tools:[tool]}} modUiSessionId={modUiSessionId} open={collapseOpen(visible,sessionKey,tool.id) ?? false} toolOpen={toolOpen} onSetOpen={setOpen}/>;
            })}</>;
            if (item.tools.length < 2) return <div className="transcript-run-item" data-run-type="tool" key={item.id}>{groupContent}</div>;
            const expanded = groupIsOpen(item.id);
            return <div className="transcript-run-item" data-run-type="tool" key={item.id}>
              <NativeToolGroupSite sessionId={modUiSessionId} group={item}
                expanded={expanded} stateToken={visible} contentToken={planContentToken}>
                {groupContent}
              </NativeToolGroupSite>
            </div>;
          }
          if (item.type === 'tool-group') {
            const expanded = groupIsOpen(item.id);
            const groupContent = <ToolGroup group={item} modUiSessionId={modUiSessionId} open={expanded}
              toolOpen={toolOpen} onSetOpen={setOpen} />;
            if (item.tools.length < 2) return <div className="transcript-run-item" data-run-type="tool" key={item.id}>{groupContent}</div>;
            return <div className="transcript-run-item" data-run-type="tool" key={item.id}>
              <NativeToolGroupSite sessionId={modUiSessionId} group={item}
                expanded={expanded} stateToken={visible}>
                {groupContent}
              </NativeToolGroupSite>
            </div>;
          }
          if (item.type === 'command') {
            if (!item.isError && isCodeReviewReceipt(item.output)) {
              return <CodeReviewRow key={item.id} agent={item.reviewAgent} onOpenAgent={onOpenAgent} activeAgentId={activeAgentId} />;
            }
            return (
              <div className="transcript-run-item" data-run-type="command" key={item.id} style={{ display: 'flex', gap: 10, animation: 'transcript-message-appear 0.3s ease' }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <NativeCommandOutputRow
                    sessionId={modUiSessionId}
                    item={item}
                    open={collapseOpen(visible, sessionKey, item.id) ?? commandDefaultOpen(item)}
                    onSetOpen={setOpen}
                  />
                </div>
              </div>
            );
          }
          if (item.type === 'visualization') {
            // Keyed by the session too: a reference is per-session, and a
            // reused fiber would keep another session's mounted webview.
            return (
              <div className="transcript-run-item" data-run-type="visualization" key={`${sessionKey}:${item.id}`} style={{ width: '100%' }}>
                {item.status === 'ready' && item.reference && (visualizationSessionId || modUiSessionId)
                  ? <VisualizationCard sessionId={visualizationSessionId || modUiSessionId} reference={item.reference} onFollowup={onVisualizationFollowup} />
                  : item.status === 'pending' ? <VisualizationPlaceholder /> : <VisualizationUnavailable />}
              </div>
            );
          }
          if (item.type === 'page') {
            return (
              <div className="transcript-run-item" data-run-type="page" key={`${sessionKey}:${item.id}`} style={{ width: '100%' }}>
                {item.status === 'ready' && item.reference && visualizationSessionId
                  ? <PrivatePageCard sessionId={visualizationSessionId} reference={item.reference} />
                  : item.status === 'pending' ? <PrivatePagePlaceholder /> : <PrivatePageUnavailable />}
              </div>
            );
          }
          if (item.type === 'compaction') {
            return (
              <div className="transcript-run-item" data-run-type="compaction" key={item.id}>
                <CompactionStatus item={item} />
              </div>
            );
          }
          return null;
          })();
          if (!content) return null;
          const sourceIds = item.type === 'tool-group' ? toolGroupSourceIds(item) : item.type === 'agents' ? item.sourceIds : [item.id];
          const uuids = [...new Set(sourceIds.flatMap(id => {
            const source = projection.source(id);
            return source ? transcriptRowUuids(source) : [];
          }))];
          const uuid = messageTarget && uuids.includes(messageTarget) ? messageTarget : uuids[0];
          const index = windowing.start + mountedIndex;
          const isChatMessage = item.type === 'narration' && (item.role === 'user' || item.role === 'assistant') && !planDocument;
          return <div className="transcript-row" data-row-type={item.type} data-message-role={item.type === 'narration' ? item.role : undefined} key={item.id} data-transcript-id={windowing.enabled ? item.id : undefined} data-transcript-index={windowing.enabled ? index : undefined}
            role={windowing.enabled ? 'listitem' : undefined} aria-posinset={windowing.enabled ? index + 1 : undefined} aria-setsize={windowing.enabled ? presentationRows.length : undefined}
            data-message-uuid={uuid} data-message-uuids={uuids.length ? uuids.join(' ') : undefined}
            style={{ ...(windowing.enabled && mountedIndex === 0 ? { marginTop: `${transcriptRowGap(presentationRows[index - 1], item)}rem` } : {}),
              ...(uuid && uuid === messageTarget && !isChatMessage ? { outline: `2px solid ${t.text3}`, outlineOffset: 4, borderRadius: 8 } : {}) }}>{content}</div>;
        })}
        </ResponseReactionScope>
        {report?.sessionKey === sessionKey && <ReportForm target={{ kind: 'ai', excerpt: report.excerpt }} close={() => setReport(undefined)} />}
        {windowing.enabled && <div className="transcript-window-spacer" aria-hidden="true" style={{ height: windowing.after }} />}
        {running && modUiSessionId && <LiveWorkPreview key={modUiSessionId} session={modUiSessionId} app={preview} />}
        <div ref={historyTailSpace} className="transcript-history-tail-space" aria-hidden="true" />

        {localPlan && <div role="dialog" aria-label={tr('desktop_stage_plan')} style={{position:'fixed',inset:'10%',zIndex:100,background:t.surface,overflow:'auto',borderRadius:16}}><button onClick={()=>setLocalPlan(null)}>{tr('desktop_stage_close_plan')}</button><PlanDocument content={localPlan.content}/></div>}

        {/*
          Mounted even while the button is hidden: it is the last child of the
          feed, and `captureAnchor` skips it by this marker. Sticky and
          zero-height keeps it out of the scroll extent — a control that changed
          `scrollHeight` would move the very bottom the tail math measures.
        */}
        <div className="desktop-stage-control" data-stage-control="jump">
          {!atTail && (
            <button
              type="button"
              className="desktop-stage-jump"
              aria-label={tr('desktop_stage_scroll_bottom')}
              title={tr('desktop_stage_scroll_bottom')}
              onClick={(event) => {
                explicitReadingLatest.current = true;
                readingLatestIntent.current++;
                armTail();
                reportReading.current?.();
                // Activating this unmounts it. A keyboard user would be left
                // with focus on the document, so hand it to the transcript they
                // just jumped to. `detail === 0` means the click came from the
                // keyboard, so a pointer never moves focus.
                if (event.detail === 0) stageRef.current?.focus({ preventScroll: true });
              }}
              style={{
                '--jump-bg': t.surface,
                '--jump-border': t.border,
                '--jump-fg': t.text2,
                '--jump-hover-bg': t.accentBg,
                '--jump-hover-fg': t.text,
              } as CSSProperties}
            >
              <Icon name="chevron" size={15} stroke={2} />
            </button>
          )}
        </div>

      </div>
    </div>
    </TranscriptLeafWindowScope.Provider>
  );
}
