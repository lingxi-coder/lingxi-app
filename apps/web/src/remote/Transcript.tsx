import { AssistantActions, ResponseReactionScope } from '../../../../packages/chat-ui/AssistantActions';
import { recordResponseFeedback, responseTime } from '../chat/responseFeedback';
import { useWebAudio } from '../chat/agent/WebAudio';
import { fileTypeIcon, transcriptRowUuids } from './reuse';
import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type RefObject } from 'react';
import { useRemoteWindow } from './useRemoteWindow';
import { createPortal } from 'react-dom';
import type { SessionAgentSummaryDto, StructuredDiffDto } from '@lingxi/bridge-client';
import { SessionThumbnail } from '../../../../packages/chat-ui/SessionThumbnail';
import type { Locale } from '../utils/locale';
import { Markdown } from './markdown';
import { imageRefOf, itemsWithExtras, type ExtraRow, type PromptMeta, type Transcript } from './sessionModel';
import { AGENT_AVATARS, agentAvatarIndex, anchorTranscriptAgents, placeTranscriptAgents, toolImages, isImageInspectionTool, isTaskProgressTool, isTaskCoordinationTool, toolGroupSummary, transcriptRows, toolDisplayHeader, toolHasBody, toolTruncationNotice, type RunItem, type ToolRunItem, type AgentTranscriptRow } from './reuse';
import { t, toolSummaryText } from './strings';
import { displayText } from './text';

function FileTypeIcon({ path }: { path: string }) {
  return <img src={fileTypeIcon(path)} alt="" aria-hidden="true" width={18} height={18} style={{ flex: 'none' }} />;
}

type FetchImage = (ref: string, size?: 'thumbnail' | 'original', signal?: AbortSignal) => Promise<string>;

interface TranscriptViewProps {
  uid?: string;
  viewport?: RefObject<HTMLDivElement>;
  following?: MutableRefObject<boolean>;
  locale: Locale;
  transcript: Transcript;
  running: boolean;
  /** This browser's device name, to tell its own prompts from other devices'. */
  deviceName: string;
  fetchImage: FetchImage;
}

function describeExtra(locale: Locale, extra: ExtraRow): string {
  if (extra.kind === 'omitted') return extra.detail ? t(locale, 'omittedKind', { kind: extra.detail }) : t(locale, 'omittedNote');
  return extra.detail ? t(locale, 'computerAccessNote', { apps: extra.detail }) : t(locale, 'computerAccessNoteNoApps');
}

function originLabel(locale: Locale, meta: PromptMeta, thisDevice: string): string {
  if (meta.origin === 'desktop') return t(locale, 'fromDesktop');
  if (meta.origin === 'scheduled') return t(locale, 'fromScheduled');
  if (meta.origin === 'bot') return meta.fromBotName ? t(locale, 'fromBot', { name: meta.fromBotName }) : t(locale, 'fromAnotherBot');
  if (meta.deviceName && meta.deviceName === thisDevice) return t(locale, 'fromThisDevice');
  return meta.deviceName ? t(locale, 'fromDevice', { name: meta.deviceName }) : t(locale, 'fromDevice', { name: '?' });
}

const untrimmed: ReadonlySet<string> = new Set();
const Choices = createContext<Map<string, boolean> | null>(null);

function useDisclosure(id: string, fallback: boolean) {
  const choices = useContext(Choices);
  const [choice, set] = useState(() => choices?.get(id));
  return [choice ?? fallback, (open: boolean) => { choices?.set(id, open); set(open); }] as const;
}

function retainGroup(previous: AgentTranscriptRow | undefined, next: AgentTranscriptRow) {
  if (previous?.type === 'tool-group' && next.type === 'tool-group'
    && previous.tools.length === next.tools.length && next.tools.every((tool, i) => previous.tools[i] === tool)) return previous;
  if (previous?.type === 'agents' && next.type === 'agents' && previous.agents.length === next.agents.length
    && next.agents.every((agent, i) => previous.agents[i] === agent
      && previous.launches.get(agent.agent_id) === next.launches.get(agent.agent_id))
    && previous.sourceIds.length === next.sourceIds.length && next.sourceIds.every((id, i) => previous.sourceIds[i] === id)) return previous;
  return next;
}

/** Structural changes rebuild placement. A token for the same open block
 * only substitutes that block in the mounted slice, even with trailing agents. */
export const TranscriptView = memo(function TranscriptView({ uid, viewport, following, locale, transcript, running, deviceName, fetchImage }: TranscriptViewProps) {
  // Remote responses use the browser speech route and its shared audio lease.
  const voice = useWebAudio({ locale, scope: 'remote-transcript', insert: () => {} });
  const choices = useRef(new Map<string, boolean>());
  const previous = useRef(new Map<string, AgentTranscriptRow>());
  const structure = transcript.stream ?? transcript;
  const rows = useMemo(() => {
    const items = itemsWithExtras(transcript.conversation.items, transcript.extras, (extra) => describeExtra(locale, extra));
    const placed = placeTranscriptAgents(transcriptRows(items, running), items, transcript.agents ?? [],
      transcript.agentAnchors ?? anchorTranscriptAgents(new Map(), items, transcript.agents ?? []));
    return placed.map(row => retainGroup(previous.current.get(row.id), row)).filter(row =>
      row.type === 'narration' || row.type === 'agents' || row.type === 'tool-group' || row.type === 'thinking'
      || row.type === 'command' || row.type === 'compaction' || (row.type === 'meta' && (row.dur || row.files?.length)));
  }, [structure, running, locale, transcript.agents, transcript.agentAnchors, transcript.extras]);
  useLayoutEffect(() => { previous.current = new Map(rows.map(row => [row.id, row])); }, [rows]);
  const trimmedByGroup = useMemo(() => {
    const groups = new Map<string, ReadonlySet<string>>();
    if (transcript.truncatedTools.size) {
      for (const row of rows) if (row.type === 'tool-group') {
        const ids = row.tools.filter(tool => transcript.truncatedTools.has(tool.id)).map(tool => tool.id);
        if (ids.length) groups.set(row.id, new Set(ids));
      }
    }
    return groups;
  }, [rows, transcript.truncatedTools]);
  const live = transcript.stream && transcript.conversation.items[transcript.stream.index];
  const { feed, start, end, before, after } = useRemoteWindow(rows, viewport, following);
  const streaming = running ? transcript.conversation.items[transcript.conversation.openAssistantIndex]?.id : undefined;
  return <ResponseReactionScope key={uid}><Choices.Provider value={choices.current}>
    <div className="rc-transcript" ref={feed} style={{ paddingBlockStart: before, paddingBlockEnd: after }}>
      {rows.slice(start, end).map((base, index) => {
        const row = live?.id === base.id && (live.type === 'narration' || live.type === 'thinking') ? live : base;
        return <div key={row.id} data-remote-row={row.id} style={{ paddingTop: start + index === 0 ? 0 : row.type === 'narration' && row.role === 'user' ? 24 : 12 }}>
          <Row locale={locale} row={row} meta={transcript.promptMeta.get(row.id)}
            trimmed={trimmedByGroup.get(row.id)} deviceName={deviceName} fetchImage={fetchImage} />
          {row.type === 'narration' && row.role === 'assistant' && row.id !== streaming &&
            <RemoteActions locale={locale} uid={uid} row={row} readAction={voice.readAction} />}
        </div>;
      })}
    </div>
    {voice.notice}
  </Choices.Provider></ResponseReactionScope>;
});

const RemoteActions = memo(function RemoteActions({ uid, locale, row, readAction }: {
  uid?: string; locale: Locale; row: Extract<RunItem, { type: 'narration' }>;
  readAction: ReturnType<typeof useWebAudio>['readAction'];
}) {
  if (row.tone || row.notice || row.loopWakeupStreak !== undefined || !row.text.trim() || isProviderDiagnostic(row.text)) return null;
  return <AssistantActions locale={locale} messageKey={JSON.stringify([row.id, row.streamed ? row.sentAt : row.transcriptUuid ?? row.sentAt])}
    text={row.text} time={responseTime(row.sentAt, locale)} speech={readAction(row.id, row.text)}
    onFeedback={uid ? reaction => void recordResponseFeedback(uid, reaction) : undefined} />;
});

const Row = memo(function Row({ locale, row, meta, trimmed, deviceName, fetchImage }: {
  locale: Locale; row: AgentTranscriptRow; meta?: PromptMeta; trimmed?: ReadonlySet<string>; deviceName: string; fetchImage: FetchImage;
}) {
  switch (row.type) {
    case 'agents':
      return <AgentGroup locale={locale} agents={row.agents} launches={row.launches} />;
    case 'tool-group':
      return (
        <ToolGroup fetchImage={fetchImage} locale={locale} tools={row.tools} trimmed={trimmed ?? untrimmed} />
      );
    case 'narration':
      return <Narration locale={locale} item={row} meta={meta} deviceName={deviceName} fetchImage={fetchImage} />;
    case 'thinking':
      return <p className="rc-thinking" role="status">{t(locale, 'thinking')}</p>;
    case 'meta':
      return row.dur || row.files?.length ? (
        <div>
          <p className="rc-meta">
            {displayText(row.dur, 120)}
            {row.files?.length ? ` · ${row.files.length} file${row.files.length === 1 ? '' : 's'}` : ''}
          </p>
          {row.files?.length ? <ul className="rc-turn-files">{row.files.map(file =>
            <li key={file.path}><FileTypeIcon path={file.path} /><span title={file.path}>{file.path}</span><small>+{file.additions} −{file.removals}</small></li>
          )}</ul> : null}
        </div>
      ) : null;
    case 'compaction':
      return <CompactionNote locale={locale} item={row} />;
    case 'command':
      return <pre className="rc-code rc-command">{row.output}</pre>;
    default:
      return null;
  }
});

const compactionLabels = {
  running: 'compacting',
  complete: 'compacted',
  error: 'compactionFailed',
  cancelled: 'compactionCancelled',
  skipped: 'compactionSkipped',
} as const;

function CompactionNote({ locale, item }: { locale: Locale; item: Extract<RunItem, { type: 'compaction' }> }) {
  const running = item.status === 'running';
  const failed = item.status === 'error';
  const label = item.status === 'complete' && item.automatic ? 'automaticallyCompacted' : compactionLabels[item.status];
  return (
    <div className={failed ? 'rc-note rc-danger' : 'rc-note'}>
      <span className={running ? 'rc-compaction-sweep' : undefined} role={failed ? 'alert' : 'status'}>
        {t(locale, label)}{failed && item.detail ? ` · ${displayText(item.detail, 120)}` : ''}
      </span>
      {running && item.startedAt !== undefined && <CompactionElapsed locale={locale} startedAt={item.startedAt} />}
    </div>
  );
}

function CompactionElapsed({ locale, startedAt }: { locale: Locale; startedAt: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1_000));
  return <span className="rc-compaction-elapsed" role="timer">{t(locale, 'compactionElapsed', { seconds: String(seconds) })}</span>;
}

// Older Desktop builds replay this diagnostic as an ordinary assistant text block.
function isProviderDiagnostic(text: string) {
  return /^all provider accounts are unavailable: \[.*\]; earliest recovery \(unix ms\): (?:None|Some\(\d+\))$/u.test(text.trim());
}
function Narration({ locale, item, meta, deviceName, fetchImage }: { locale: Locale; item: Extract<RunItem, { type: 'narration' }>; meta: PromptMeta | undefined; deviceName: string; fetchImage: FetchImage }) {
  if (item.role === 'user') {
    return (
      <div className="rc-user">
        {meta ? <span className="rc-origin">{originLabel(locale, meta, deviceName)}</span> : null}
        <div className="rc-bubble">
          {item.text ? <p className="rc-plain">{item.text}</p> : null}
          <Images images={item.images ?? []} locale={locale} fetchImage={fetchImage} />
        </div>
      </div>
    );
  }
  if (item.role === 'assistant') {
    if (isProviderDiagnostic(item.text)) {
      return <p className="rc-note rc-danger" role="status" data-inbox-uuids={transcriptRowUuids(item).join(' ') || undefined}>
        {t(locale, 'providerAccountsUnavailable')}
      </p>;
    }
    return (
      <div className="rc-assistant" data-inbox-uuids={transcriptRowUuids(item).join(' ') || undefined}>
        <Markdown text={item.text} />
      </div>
    );
  }
  return <p data-inbox-uuids={transcriptRowUuids(item).join(' ') || undefined} className={`rc-note${item.tone === 'danger' ? ' rc-danger' : ''}`}>{item.text}</p>;
}

function Images({ images, locale, fetchImage }: { images: readonly { media_type: string; url: string }[]; locale: Locale; fetchImage: FetchImage }) {
  if (images.length === 0) return null;
  return (
    <div className="rc-images">
      {images.map((image, index) => (
        <RemoteImage key={`${index}:${image.url.slice(0, 64)}`} url={image.url} locale={locale} fetchImage={fetchImage} />
      ))}
    </div>
  );
}

function useRemoteOriginal(url: string, fetchImage: FetchImage) {
  const reference = imageRefOf(url);
  const [result, setResult] = useState<{ source: string | null; reference: string; loader: FetchImage }>();
  useEffect(() => {
    if (!reference) return;
    let cancelled = false;
    void fetchImage(reference, 'original').then(
      (image) => { if (!cancelled) setResult({ source: image, reference, loader: fetchImage }); },
      () => { if (!cancelled) setResult({ source: null, reference, loader: fetchImage }); },
    );
    return () => { cancelled = true; };
  }, [fetchImage, reference]);
  return reference ? (result?.reference === reference && result.loader === fetchImage ? result.source : undefined) : url;
}

function RemoteImage({ url, locale, fetchImage }: { url: string; locale: Locale; fetchImage: FetchImage }) {
  const [open, setOpen] = useState(false);
  const reference = imageRefOf(url);
  const provisional = reference?.split(':')[1] === 'v';
  const load = useCallback((signal: AbortSignal) => fetchImage(reference!, 'thumbnail', signal), [fetchImage, reference]);

  return (
    <>
      <button type="button" className="rc-image-ref" aria-haspopup="dialog" disabled={provisional}
        aria-label={t(locale, 'imageLoad')} onClick={() => setOpen(true)}>
        <SessionThumbnail src={reference ? undefined : url} load={reference && !provisional ? load : undefined}
          alt={t(locale, 'imageAlt')} placeholder={<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor">
            <rect x="1.5" y="2" width="13" height="12" rx="2" /><circle cx="5.5" cy="5.5" r="1" /><path d="m2 12 3.5-3.5 2.1 2.1 3.1-4 3.8 3.4" />
          </svg>} loadingLabel={t(locale, 'imageLoading')} failedLabel={t(locale, 'imageFailed')} />
      </button>
      {open && createPortal(<RemoteImageDialog url={url} locale={locale} fetchImage={fetchImage} onClose={() => setOpen(false)} />, document.body)}
    </>
  );
}

function RemoteImageDialog({ url, locale, fetchImage, onClose }: { url: string; locale: Locale; fetchImage: FetchImage; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const source = useRemoteOriginal(url, fetchImage);
  const [paint, setPaint] = useState<{ url: string; failed: boolean }>();
  const painted = source && paint?.url === source ? paint : undefined;
  const failed = source === null || painted?.failed;
  const ready = painted && !painted.failed;
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} className="rc-image-preview" aria-label={t(locale, 'imageAlt')} onClose={onClose}>
    <button autoFocus type="button" className="rc-image-preview-close"
      aria-label={t(locale, 'closeImagePreview')} onClick={() => dialog.current?.close()}>×</button>
    <div className="rc-image-preview-media">
      {source && !failed && <img src={source} alt={t(locale, 'imageAlt')} decoding="async" style={{ opacity: ready ? 1 : 0 }}
        onLoad={() => setPaint({ url: source, failed: false })} onError={() => setPaint({ url: source, failed: true })} />}
      {!ready && <p className={failed ? undefined : 'session-image-loading-status'}
        role={failed ? 'alert' : 'status'}>{t(locale, failed ? 'imageFailed' : 'imageLoading')}</p>}
    </div>
  </dialog>;
}

function ToolGlyph({ tool }: { tool: ToolRunItem }) {
  const task = isTaskProgressTool(tool.tool);
  const send = /(?:^|__)(?:SendMessage|send_message)$/i.test(tool.tool);
  const kind = tool.tool === 'LocalApp' ? 'local-app' : tool.tool.toLowerCase() === 'browser' ? 'globe' : task ? 'tasks' : send ? 'send' : tool.tool === 'ToolSearch' ? 'search' : toolImages(tool).length || isImageInspectionTool(tool.tool) ? 'image' : tool.view.verb;
  let artwork;
  switch (kind) {
    case 'image': artwork = <><rect x="1.5" y="2" width="13" height="12" rx="2" /><circle cx="5.5" cy="5.5" r="1" /><path d="m2 12 3.5-3.5 2.3 2.3 3-4L14 10" /></>; break;
    case 'local-app': artwork = <><rect x="2" y="2" width="4.5" height="4.5" rx="1.2" /><rect x="9.5" y="2" width="4.5" height="4.5" rx="1.2" /><rect x="2" y="9.5" width="4.5" height="4.5" rx="1.2" /><rect x="9.5" y="9.5" width="4.5" height="4.5" rx="1.2" /></>; break;
    case 'tasks': artwork = <><path d="m1.8 3.3 1.1 1.1 2-2.2M7 3.5h7M7 8h7M7 12.5h7" /><circle cx="3.2" cy="8" r="1.1" /><circle cx="3.2" cy="12.5" r="1.1" /></>; break;
    case 'send': artwork = <path d="m14 2-4.5 12-2.6-5-5-2.5L14 2ZM7 9l7-7" />; break;
    case 'search': artwork = <><circle cx="6.7" cy="6.7" r="4.5" /><path d="m10 10 3.5 3.5" /></>; break;
    case 'shell': case 'output': artwork = <><rect x="1.5" y="2" width="13" height="12" rx="2" /><path d="m4 5 2.5 3L4 11m5 0h3" /></>; break;
    case 'globe': case 'fetch': artwork = <><circle cx="8" cy="8" r="6" /><ellipse cx="8" cy="8" rx="2.5" ry="6" /><path d="M2 8h12" /></>; break;
    case 'create': case 'update': artwork = <><path d="m3 10 7.5-7.5a1.5 1.5 0 0 1 2 2L5 12l-3 1 1-3Zm6-6 3 3M8 14h6" /></>; break;
    case 'read': artwork = <><path d="M8 3c-2-2-5-1-6 0v10c2-1 4-1 6 0 2-1 4-1 6 0V3c-1-1-4-2-6 0Zm0 0v10" /></>; break;
    case 'kill': artwork = <rect x="3" y="3" width="10" height="10" rx="2" />; break;
    case 'skill': artwork = <path d="m8 1 1.7 5.3L15 8l-5.3 1.7L8 15l-1.7-5.3L1 8l5.3-1.7L8 1Z" />; break;
    default: artwork = <path d="M10 2a4 4 0 0 0-5 5L1.5 11a2 2 0 0 0 3 3L9 10a4 4 0 0 0 5-5l-3 2-2-2 1-3Z" />;
  }
  return <svg className="rc-tool-glyph" data-tool-icon={kind} width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{artwork}</svg>;
}

function AgentGroup({ locale, agents, launches }: { locale: Locale; agents: readonly SessionAgentSummaryDto[]; launches: ReadonlyMap<string, ToolRunItem> }) {
  const choices = useContext(Choices);
  const [open, setOpen] = useDisclosure(`agents:${agents[0]!.agent_id}`, false);
  const status = (agent: SessionAgentSummaryDto): string => {
    if (['running', 'working'].includes(agent.status)) return t(locale, 'agentStarted');
    if (agent.report_delivery === 'withheld') return t(locale, 'agentWithheld');
    if (agent.report_delivery === 'pending') return t(locale, 'agentPending');
    if (agent.report_delivery === 'flagged') return t(locale, 'agentFlagged');
    if (agent.status === 'completed') return t(locale, agent.report_delivery === 'delivered' ? 'agentFinished' : 'agentExecutionEnded');
    if (['failed', 'error'].includes(agent.status)) return t(locale, 'toolFailed');
    return agent.status;
  };
  const attention = (agent: SessionAgentSummaryDto) => ['failed', 'error'].includes(agent.status) || agent.report_delivery === 'withheld';
  const states = new Map<string, { count: number; failed: boolean }>();
  for (const agent of agents) { const label = status(agent); const old = states.get(label); states.set(label, { count: (old?.count ?? 0) + 1, failed: attention(agent) }); }
  const name = (agent: SessionAgentSummaryDto) => agent.name.trim() || agent.agent_type || 'Agent';
  const avatar = (agent: SessionAgentSummaryDto) => <picture className="rc-agent-avatar" key={agent.agent_id} aria-hidden="true">
    <img className="rc-avatar-dark" src={AGENT_AVATARS[agentAvatarIndex(agent.agent_id)].dark} width="18" height="18" alt="" />
    <img className="rc-avatar-light" src={AGENT_AVATARS[agentAvatarIndex(agent.agent_id)].light} width="18" height="18" alt="" />
  </picture>;
  const member = (agent: SessionAgentSummaryDto) => <details className="rc-agent-member" key={agent.agent_id}
    open={choices?.get(`member:${agent.agent_id}`)}
    onToggle={event => choices?.set(`member:${agent.agent_id}`, event.currentTarget.open)}>
    <summary>{avatar(agent)}<span className="rc-inline-label">{name(agent)}</span><span className={attention(agent) ? 'rc-danger' : 'rc-inline-state'}>{status(agent)}</span><span className="rc-inline-arrow" aria-hidden="true">›</span></summary>
    <p className="rc-note">{[agent.agent_type, launches.get(agent.agent_id)?.view.primary, agent.latest_activity !== 'SubagentHandback' && agent.latest_activity].filter(Boolean).join(' · ') || status(agent)}</p>
    {launches.get(agent.agent_id)?.result?.body ? <pre className="rc-code">{launches.get(agent.agent_id)!.result!.body}</pre> : null}
  </details>;
  if (agents.length === 1) return <div className="rc-agent-group">{member(agents[0]!)}</div>;
  return <div className="rc-agent-group">
    <button className="rc-inline-row" type="button" aria-expanded={open} onClick={() => setOpen(!open)} title={agents.map(agent => `${name(agent)} · ${status(agent)}`).join('; ')}>
      <span className="rc-agent-avatars">{agents.slice(0, 3).map(avatar)}{agents.length > 3 ? <span>+{agents.length - 3}</span> : null}</span>
      <span className="rc-inline-label">{agents.map(name).join(locale === 'zh' ? '、' : ', ')}</span>
      <span className="rc-inline-state">{[...states].sort((a, b) => Number(b[1].failed) - Number(a[1].failed)).map(([label, state], i) => <span key={label} className={state.failed ? 'rc-danger' : undefined}>{i ? ' · ' : ''}{states.size > 1 ? `${state.count} ` : ''}{label}</span>)}</span>
      <span className="rc-inline-arrow" aria-hidden="true">{open ? '⌄' : '›'}</span>
    </button>
    {open ? <div className="rc-inline-members">{agents.map(member)}</div> : null}
  </div>;
}

function ToolGroup({ locale, tools, trimmed, fetchImage }: { fetchImage: FetchImage; locale: Locale; tools: ToolRunItem[]; trimmed: ReadonlySet<string> }) {
  const [open, setOpen] = useDisclosure(`group:${tools[0]!.id}`, false);
  if (tools.length === 1) return <ToolCard fetchImage={fetchImage} locale={locale} tool={tools[0]!} trimmed={trimmed.has(tools[0]!.id)} />;
  const taskCoordination = tools.every(isTaskCoordinationTool);
  const first = tools[0]!;
  const running = tools.some(tool => tool.status === 'running');
  const failed = tools.every(tool => tool.status === 'error');
  const label = toolGroupSummary(tools, key => toolSummaryText(locale, key));
  return <div className="rc-tools">
    <button className="rc-inline-row" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
      <ToolGlyph tool={taskCoordination ? { ...first, tool: 'TaskList' } : first} />
      <span className="rc-inline-label" title={label}>{label}</span>{' '}
      <span className="rc-inline-state rc-tool-group-status" role="status">{running ? t(locale, 'toolRunning') : failed ? t(locale, 'toolFailed') : ''}</span>
      <span className="rc-inline-arrow" aria-hidden="true">{open ? '⌄' : '›'}</span>
    </button>
    {open ? <div className="rc-inline-members">{tools.map(tool => <ToolCard fetchImage={fetchImage} key={tool.id} locale={locale} tool={tool} trimmed={trimmed.has(tool.id)} />)}</div> : null}
  </div>;
}

function groupLabel(locale: Locale, tool: ToolRunItem): string {
  switch (tool.view.verb) {
    case 'read': return t(locale, 'groupRead');
    case 'search': return t(locale, 'groupSearch');
    case 'shell': return t(locale, 'groupShell');
    case 'fetch': return t(locale, 'groupFetch');
    default: return toolDisplayHeader(tool).label || tool.tool;
  }
}

function toolLabel(locale: Locale, tool: ToolRunItem): string {
  if (tool.tool === 'LocalApp') return [t(locale, 'localApp'), tool.view.primary || (tool.status === 'error' ? undefined : tool.result?.headline)].filter(Boolean).join(' ');
  const argument = tool.view.primary || (tool.view.verb === 'shell' ? tool.view.sub_line?.text : undefined);
  if (argument && ['read', 'search', 'shell', 'fetch', 'create', 'update'].includes(tool.view.verb)) {
    return `${groupLabel(locale, tool)} ${argument}`;
  }
  return tool.view.primary ? `${tool.view.label || tool.tool} ${tool.view.primary}${tool.view.qualifier ? ` ${tool.view.qualifier}` : ''}` : toolDisplayHeader(tool).title || tool.tool;
}

function ToolCard({ locale, tool, trimmed, fetchImage }: { fetchImage: FetchImage; locale: Locale; tool: ToolRunItem; trimmed: boolean }) {
  const images = toolImages(tool);
  const [open, setOpen] = useDisclosure(`tool:${tool.id}`, images.length > 0);
  const body = images.length > 0 || toolHasBody(tool);
  const notice = toolTruncationNotice(tool);
  const label = images.length === 1 ? t(locale, 'viewedImage')
    : images.length > 1 || body && !open && tool.status === 'done' && isImageInspectionTool(tool.tool)
    ? toolSummaryText(locale, 'chat_tool_group_image_done') : toolLabel(locale, tool);
  return (
    <div className={`rc-tool rc-tool-${tool.status}`}>
      <button type="button" className="rc-tool-head" onClick={() => setOpen(!open)} disabled={!body} aria-expanded={body ? open : undefined}>
        <ToolGlyph tool={tool} /><span className="rc-tool-title" title={displayText(label, 1000)}>{displayText(label, 300)}</span>
        {tool.status === 'running' ? <span className="rc-tool-state">{t(locale, 'toolRunning')}</span> : null}
        {tool.status === 'error' ? <span className="rc-tool-state rc-danger">{t(locale, 'toolFailed')}</span> : null}
        {body ? <span className="rc-inline-arrow" aria-hidden="true">{open ? '⌄' : '›'}</span> : null}
      </button>
      {open && images.length > 0 ? <div className="rc-images rc-tool-images">
        {images.map((url, index) => <RemoteImage key={index} url={url} locale={locale} fetchImage={fetchImage} />)}
      </div> : null}
      {open && !images.length && tool.result?.headline ? <p className="rc-tool-headline">{displayText(tool.result.headline, 300)}</p> : null}
      {open && tool.result?.diff ? <Diff diff={tool.result.diff} /> : null}
      {open && !images.length && tool.result?.body ? <pre className="rc-code">{tool.result.body}</pre> : null}
      {open && !images.length && notice ? <p className="rc-note">{notice}</p> : null}
      {trimmed ? <p className="rc-note">{t(locale, 'truncatedTool')}</p> : null}
    </div>
  );
}

function Diff({ diff }: { diff: StructuredDiffDto }) {
  return (
    <pre className="rc-code rc-diff">
      {diff.file_path ? <span className="rc-diff-file"><FileTypeIcon path={diff.file_path} /> {displayText(diff.file_path, 300)}{'\n'}</span> : null}
      {diff.rows.map((row, index) => (
        <span key={index} className={`rc-diff-${row.kind}`}>
          {row.kind === 'add' ? '+' : row.kind === 'remove' ? '-' : ' '}
          {row.segments.map((segment, i) => (
            <span key={i} className={segment.emph ? 'rc-diff-emph' : undefined}>{segment.text}</span>
          ))}
          {'\n'}
        </span>
      ))}
    </pre>
  );
}
