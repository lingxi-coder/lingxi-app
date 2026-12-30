import { ImagePreview } from './ImagePreview';
import { toolImages } from './toolImages';
import { toolDenial } from '../model/toolDenial';
import { tr } from '../i18n/locale';
import { useI18n } from '../i18n/useI18n';
import { LocalAppCard } from './LocalApps';
import { localAppReference } from '../model/localAppReference';
import { isImageInspectionTool, isTaskProgressTool, isTaskCoordinationTool, toolRowPresentation } from './toolPresentation';
/**
 * One tool call in the transcript.
 *
 * Ordinary rows render the engine's PRE-DERIVED view. Completed questionnaires
 * additionally retain their verbatim structured question/answer content;
 * `view` (a `ToolHeaderDto`) and
 * `result` (a `ToolResultDisplayDto`) arrived already composed, which is the
 * whole point of the change — four clients each summarising the same payload
 * had drifted into four different answers.
 *
 * Three details worth keeping:
 *
 *  - **The title truncates tail-FIRST.** `Update(/very/long/path/to/host.rs)`
 *    must keep `host.rs` when it overflows, so the argument is laid out
 *    `direction: rtl` and clipped at its head. (The parentheses are rendered as
 *    separate LTR runs so bidi does not reorder them around the path, and the
 *    path itself is LRM-fenced — see `bidi.ts` for why an unfenced absolute
 *    path renders with its leading `/` moved to the END.)
 *  - **No body ⇒ no chevron.** The previous card set `expandable: true`
 *    unconditionally, so an empty result offered a disclosure that opened onto
 *    nothing.
 *  - **Open/closed state is owned by the caller.** This list recycles rows;
 *    row-local state would be reassigned to a different call on scroll.
 */

import { memo, type CSSProperties } from 'react';
import { AskUserQuestionSummary, questionAnswers } from './AskUserQuestionSummary';
import type { ToolIconDto } from '@lingxi/bridge-client';

import { standaloneJsonForDisplay } from '../markdown';
import type { ToolRunItem } from '../model/runItem';
import { toolDisplayHeader, toolHasBody, toolTruncationNotice } from '../model/runItem';
import { nativeToolResultProps, nativeToolUseProps } from './nativeUiSiteProps';
import { localAppToolRequiresCode } from '../bridge/localAppErrors';
import { useT } from '../theme/ThemeContext';
import { ltrAnchored } from './bidi';
import { CodeBlock } from './CodeBlock';
import { DiffView } from './DiffView';
import { Disclosure } from './Disclosure';
import { Icon } from './Icon';
import { MarkdownContent } from './MarkdownContent';
import { ToolActivityIcon } from './ToolActivityIcon';
import { ToolDetailPanel } from './ToolDetailPanel';
import { ComputerApplicationIcon } from './ComputerApplicationIcon';
import { AgentAvatar } from './AgentAvatar';
import { ModUiParentSite } from './modUiAbovePrompt';

const TITLE_STYLE: CSSProperties = Object.freeze({
  fontSize: 13,
  fontWeight: 500,
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  // Clip the HEAD of a long argument, not its tail — a path's filename is the
  // part that identifies it.
  direction: 'rtl',
  textAlign: 'left',
});

export interface ToolCallProps {
  item: ToolRunItem;
  /** Real desktop session id for Native ToolUse/ToolResult render sites. */
  modUiSessionId?: string;
  /** Explicit user choice, or `undefined` to use the engine's default. */
  open?: boolean;
  /** Record an explicit choice for this id in the caller's store. */
  onSetOpen(id: string, next: boolean): void;
}

/** `12s` / `1m 04s` — the heartbeat clock for a still-running call. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1_000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
}

const SEMANTIC_TOOL_ICONS = {
  read: 'file', search: 'search', list: 'list', edit: 'compose', terminal: 'terminal',
  globe: 'globe', agent: 'agent', list_checks: 'tasks', sparkles: 'spark',
  plug: 'plug', output: 'output', stop: 'stop', wrench: 'box',
} satisfies Record<ToolIconDto, string>;

/** Existing icon vocabulary mapped onto the engine's open-ended tool verbs. */
export function toolIconName(verb: string, tool?: string, icon?: ToolIconDto): string {
  if ((tool ?? verb).toLowerCase() === 'computer') return 'computer';
  if (tool === 'LocalApp' || verb === 'LocalApp') return 'local-app';
  if ((tool ?? verb).toLowerCase() === 'browser') return 'globe';
  if (isTaskProgressTool(tool ?? verb)) return 'tasks';
  if (tool === 'ToolSearch') return 'search';
  // Generic MCP verbs do not distinguish visual/media and messaging tools.
  const identity = (verb.toLowerCase() === 'generic' ? tool?.split('__').at(-1) ?? verb : verb).toLowerCase();
  if (identity === 'sendmessage' || /(?:^|_)send_message(?:_|$)/.test(identity)) return 'send';
  if (/(?:^|_)(?:send_input|message|chat)(?:_|$)/.test(identity)) return 'chat';
  if (/(?:^|_)(?:view_image|image|images|screenshot)(?:_|$)/.test(identity)) return 'image';
  const isMcp = /^(?:mcp__|mcp[.:/])/i.test(tool ?? verb);
  if (isMcp && (!icon || icon === 'wrench') && verb.toLowerCase() === 'generic') return 'mcp-fallback';
  if (icon) return SEMANTIC_TOOL_ICONS[icon] ?? 'box';
  const value = verb.toLowerCase();
  if (value === 'fetch') return 'globe';
  if (value === 'skill') return 'spark';
  if (value === 'output') return 'output';
  if (value === 'kill') return 'stop';
  if (['search', 'find', 'grep', 'web'].some((part) => value.includes(part))) return 'search';
  if (['bash', 'shell', 'terminal', 'command', 'exec'].some((part) => value.includes(part))) return 'terminal';
  // `TodoWrite` is a task tool even though it also contains "write".
  if (['todo', 'task', 'plan'].some((part) => value.includes(part))) return 'tasks';
  if (['edit', 'write', 'update', 'create', 'patch'].some((part) => value.includes(part))) return 'compose';
  if (['git', 'commit', 'branch'].some((part) => value.includes(part))) return 'git';
  if (['read', 'file', 'glob', 'directory', 'list'].some((part) => value.includes(part))) return 'file';
  return isMcp ? 'mcp-fallback' : 'box';
}

function ToolGlyph({ item, permissionRequest, image }: { item: ToolRunItem; permissionRequest: boolean; image: boolean }) {
  return (
    <span
      className="tool-row-icon"
      aria-hidden="true"
      style={{
        width: 20, height: 20, flexShrink: 0,
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
      }}
    >
      {image ? <ToolActivityIcon name="image" />
        : permissionRequest ? <Icon name="hand" size={18} stroke={1.7} />
        : item.agentId ? <AgentAvatar agentId={item.agentId} size={14} />
        : <ComputerApplicationIcon item={item} fallback={<ToolActivityIcon name={toolIconName(item.view.verb, item.tool, item.view.icon)} />} />}
    </span>
  );
}

export const ToolCall = memo(function ToolCall({ item, modUiSessionId, open, onSetOpen }: ToolCallProps) {
  const t = useT();
  useI18n();
  const { result } = item;
  const view = toolDisplayHeader(item);
  const denial = toolDenial(item.status === 'error', result?.headline, result?.body);
  const denialTitle = denial ? tr(denial.autoReview ? 'desktop_ui_tool_denied_auto_review' : 'desktop_ui_tool_denied') : '';
  const permissionRequest = /permission/i.test(`${item.tool} ${view.label} ${view.title}`);
  const isLocalApp = item.tool === 'LocalApp';
  const skillInstructions = item.view.verb.toLowerCase() === 'skill';
  const requiresCode = localAppToolRequiresCode(item.tool, item.status, result?.headline, result?.body);
  const images = toolImages(item).filter(src => src.startsWith('data:'));
  const expandable = images.length > 0 || requiresCode || Boolean(denial) || toolHasBody(item);
  const isOpen = open ?? (images.length > 0);

  // Compose from the parts so the argument can be truncated on its own; fall
  // back to the pre-composed English `title` when there is no primary.
  const presentation = permissionRequest ? null : toolRowPresentation(item);
  const collapsedImage = expandable && item.status === 'done' && !isOpen && isImageInspectionTool(item.tool);
  const imageSummary = images.length === 1 ? tr('desktop_misc_viewed_image')
    : images.length > 1 || collapsedImage ? tr('chat_tool_group_image_done') : '';
  const title = denial ? <span>{denialTitle}</span> : imageSummary ? imageSummary : presentation ? <>
    <span className="tool-row-action">{presentation.action}</span>
    <span className={presentation.file ? 'tool-row-argument tool-row-file' : 'tool-row-argument'}
      title={presentation.argument} style={{ ...TITLE_STYLE, direction: presentation.file ? 'rtl' : 'ltr', fontWeight: 400 }}>
      {presentation.file ? ltrAnchored(presentation.displayArgument) : presentation.displayArgument.replace(/\s+/g, ' ')}
    </span>
    {presentation.qualifier && <span className="tool-row-qualifier">{presentation.qualifier}</span>}
  </> : view.primary
    ? (
      <>
        <span dir="ltr">{`${view.label}(`}</span>
        {/* LRM-fenced: `direction: rtl` would otherwise send the leading `/` of
            an absolute path to the far right. */}
        <span className="tool-row-argument" title={view.primary} style={{ ...TITLE_STYLE, direction: /web|fetch/.test(item.view.verb) || isTaskCoordinationTool(item) || item.tool === 'ToolSearch' ? 'ltr' : 'rtl' }}>{ltrAnchored(view.primary)}</span>
        <span dir="ltr">{`)${view.qualifier ?? ''}`}</span>
      </>
    )
    : <span>{view.title}</span>;

  const headline = requiresCode ? tr('local_app_development_requires_code') : result?.headline;
  const body = images.length ? undefined : requiresCode ? tr('local_app_development_requires_code') : result?.body;
  const jsonBody = isOpen && body !== undefined ? standaloneJsonForDisplay(body) : undefined;
  const diff = result?.diff;

  // Keep truncation visible in the compact response line and repeat the
  // detailed notice under the body once it is opened.
  const truncationNotice = toolTruncationNotice(item);
  const shownLines = isOpen && truncationNotice && body !== undefined ? body.replace(/\n$/, '').split('\n').length : 0;
  const translatedTruncation = !isOpen || !truncationNotice ? null
    : result && body !== undefined && result.body_lines > shownLines
      ? tr('desktop_ui_truncated_lines', shownLines, result.body_lines)
      : tr('desktop_ui_output_truncated');

  const response = [headline, truncationNotice ? tr('desktop_ui_truncated_suffix') : undefined]
    .filter(Boolean)
    .join(' ');
  const permissionStatusText = headline ?? '';
  const permissionStatusInBody = permissionRequest && expandable && Boolean(permissionStatusText);
  const compactError = item.status === 'error' && expandable && !permissionRequest;
  const summaryResponse = requiresCode
    ? response
    : compactError
    ? tr('desktop_ui_tool_attempt_unsuccessful')
    : item.tool === 'WebSearch' && item.status === 'done' && expandable
    ? `${tr('desktop_ui_search_completed')}${truncationNotice ? ` ${tr('desktop_ui_truncated_suffix')}` : ''}`
    : permissionStatusInBody
    ? (truncationNotice ? tr('desktop_ui_truncated_suffix') : '')
    : response;
  const permissionStatusTone = /denied|rejected|failed|cancel/i.test(permissionStatusText)
    ? 'danger'
    : /accepted|approved|granted|allowed/i.test(permissionStatusText)
      ? 'success'
      : 'neutral';
  const permissionStatusIcon = permissionStatusTone === 'success'
    ? 'check'
    : permissionStatusTone === 'danger'
      ? 'x'
      : 'info';

  // Without a detail body, the result must remain visible in this row.
  const responseInTitle = presentation?.argument === summaryResponse;
  const showResponse = !(isLocalApp && item.status !== 'error' && (expandable || responseInTitle))
    && !(presentation && item.status === 'done' && body !== undefined && expandable);
  const diffStats = item.status === 'done' && !permissionRequest && diff && ['update', 'create'].includes(view.verb) ? diff : undefined;
  const summary = (
    <span className="tool-call-summary" style={requiresCode ? { flexWrap: 'wrap', overflow: 'visible' } : undefined}>
      {denial ? <span style={{ color: t.dark ? "#e9a56b" : "#a64212", display: "inline-flex", flexShrink: 0 }}><ToolActivityIcon name="shield-terminal" /></span> : <ToolGlyph item={item} permissionRequest={permissionRequest} image={images.length > 0} />}
      <span
        className="tool-row-title"
        style={{
          display: 'flex', alignItems: 'center', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
          fontSize: permissionRequest ? 14 : 13,
          lineHeight: permissionRequest ? 1.35 : 1.4,
          fontWeight: permissionRequest ? 620 : 400,
        }}
      >
        {title}
        {!denial && !images.length && view.sub_line && !(presentation && view.verb === 'shell') && (
          <span className="tool-row-inline-detail mono-code">
            {' · '}{view.sub_line.prefix}{view.sub_line.text}
          </span>
        )}
      </span>
      {diffStats && <span className="tool-row-diff-stats" aria-label={tr('desktop_ui_edit_counts', diffStats.additions, diffStats.removals)}>+{diffStats.additions} −{diffStats.removals}</span>}
      {(item.status === 'running' || (item.status === 'done' && diffStats && diffStats.additions + diffStats.removals > 0)) &&
        <span className="tool-row-state-dot" role={item.status === 'running' ? 'status' : undefined} aria-label={item.status === 'running' ? tr("remote_status_running") : tr("desktop_ui_file_changed")} />}
      {!denial && !imageSummary && showResponse && !diffStats && summaryResponse && <span className={compactError ? 'tool-row-status' : 'tool-row-response'}
        style={requiresCode ? { flex: '1 0 100%', whiteSpace: 'normal', overflowWrap: 'anywhere' } : undefined}>{summaryResponse}</span>}
    </span>
  );

  const resultContent = <>
    {compactError && body === undefined && headline && <div className="tool-result-error">{headline}</div>}
    {diff && (
      <div style={{ marginTop: 6 }}>
        <DiffView diff={diff} />
      </div>
    )}
    {body !== undefined && (
      permissionRequest && jsonBody === undefined ? (
        <div className="permission-tool-message">{body}</div>
      ) : skillInstructions && jsonBody === undefined ? (
        <div className="tool-skill-instructions">
          <MarkdownContent text={body} variant="compact" />
        </div>
      ) : jsonBody !== undefined ? (
        <div className="tool-result-code">
          <CodeBlock code={jsonBody} language="json" variant="tool" />
        </div>
      ) : (
        <pre
          className={compactError ? 'tool-result-error tool-result-text' : 'mono-code tool-result-text'}
        >
          {body}
        </pre>
      )
    )}
    {permissionStatusInBody && (
      <div className="permission-tool-status" data-tone={permissionStatusTone} role="status">
        <Icon name={permissionStatusIcon} size={14} stroke={2} />
        <span>{permissionStatusText}</span>
      </div>
    )}
    {truncationNotice && (
      <div style={{ marginTop: 4, fontSize: 11.5, fontStyle: 'italic', color: t.text4 }}>
          {translatedTruncation}
      </div>
    )}
  </>;
  const detailContent = images.length ? (
    <div className="tool-image-previews">
      {images.map((src, index) => <ImagePreview key={index} src={src}
        alt={images.length === 1 ? imageSummary : `${imageSummary} ${index + 1}`} />)}
    </div>
  ) : denial ? <>
    <ToolDetailPanel label={view.verb === 'shell' ? 'Shell' : view.label}
      footer={view.verb === 'shell' ? tr('desktop_ui_tool_denied_exit_unknown') : undefined}>
      {view.sub_line && <div className="tool-denial-command"><pre className="mono-code tool-result-command">{view.sub_line.prefix}{view.sub_line.text}</pre>
        <button type="button" className="tool-denial-copy" aria-label={tr('chat_copy_code')}
          onClick={() => { void navigator.clipboard.writeText(view.sub_line!.text); }}><Icon name="copy" size={14} /></button></div>}
      {!view.sub_line && view.primary && <pre className="mono-code tool-result-command">{view.primary}</pre>}
      <pre className="mono-code tool-result-text">{tr('desktop_ui_tool_denied_no_output')}</pre>
    </ToolDetailPanel>
    <div className="tool-denial-reason">
      <div className="tool-denial-reason-label">{tr('desktop_ui_tool_denied_reason')}</div>
      <div style={{ color: t.text3, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{denial.reason}</div>
      {translatedTruncation && <div>{translatedTruncation}</div>}
    </div>
  </> : permissionRequest ? resultContent : (
    <ToolDetailPanel label={view.verb === 'shell' ? 'Shell' : skillInstructions ? tr('desktop_ui_skill_instructions') : view.label}
      footer={<>
        <Icon name={item.status === 'done' ? 'check' : item.status === 'error' ? 'x' : 'clock'} size={13} stroke={1.7} />
        <span>{tr(`desktop_ui_tool_result_${item.status}`)}</span>
      </>}>
      {view.verb === 'shell' && view.sub_line && <pre className="mono-code tool-result-command">
        {view.sub_line.prefix}{view.sub_line.text}
      </pre>}
      {resultContent}
    </ToolDetailPanel>
  );
  const answeredQuestions = questionAnswers(item);
  const rowContent = localAppReference(item) ? (
    <LocalAppCard item={item} />
  ) : answeredQuestions ? (
    <AskUserQuestionSummary id={item.id} rows={answeredQuestions} open={open ?? true}
      onToggle={() => onSetOpen(item.id, !(open ?? true))}
      keepMounted={Boolean(modUiSessionId)}
      renderBody={(body) => <ModUiParentSite sessionId={modUiSessionId ?? ''}
        surface="desktop" component="ToolResult" instanceId={`tool-result:${item.id}`}
        props={nativeToolResultProps(item)} engineFallback={body}>{body}</ModUiParentSite>} />
  ) : (
    <div
      className="transcript-tool-row"
      data-status={item.status}
      data-kind={images.length ? 'image' : permissionRequest ? 'permission' : isLocalApp ? 'local-app' : undefined}
      style={{
        minWidth: 0, maxWidth: '100%',
        display: 'flex', flexDirection: 'column', gap: 4,
        padding: permissionRequest ? '2px 0' : 0, position: 'relative',
        '--tool-label-color': item.status === 'error' || permissionRequest ? t.text2 : t.text3,
        '--tool-hover-background': t.surfaceHover,
        '--tool-hover-color': t.text,
        '--tool-focus-color': t.text,
        '--tool-focus-ring': t.accent,
        '--tool-argument-color': t.text4,
        '--tool-state-color': t.accent,
        '--tool-icon-color': item.status === 'error' ? t.danger : permissionRequest ? t.accent : t.text3,
        '--permission-text': t.text2,
        '--permission-muted': t.text3,
        '--sweep-base': item.status === 'error' ? t.danger : t.text3,
        '--sweep-highlight': item.status === 'error' ? t.danger : t.text,
        '--permission-accent': t.accent,
        '--permission-surface': t.surface,
        '--permission-border': t.border,
        '--permission-success': t.ok,
        '--permission-danger': t.danger,
      } as CSSProperties}
    >
      {/* The call and its response share one Thought-like disclosure row. */}
      {expandable ? (
        <Disclosure
          id={item.id}
          open={isOpen}
          keepMounted={item.status !== 'running' && Boolean(modUiSessionId)}
          onToggle={() => onSetOpen(item.id, !isOpen)}
          summary={summary}
          label={denial ? denialTitle : imageSummary || `${presentation ? `${presentation.action} ${presentation.argument}${presentation.qualifier ?? ''}` : view.primary ? `${view.label}(${view.primary})${view.qualifier ?? ''}` : view.title}${!diffStats && summaryResponse && (!isLocalApp || showResponse) ? ` · ${summaryResponse}` : ''}`}
          buttonClassName="tool-disclosure-trigger"
          buttonStyle={{ width: permissionRequest ? '100%' : 'fit-content', maxWidth: '100%', minHeight: permissionRequest ? 40 : 28, margin: 0, padding: '2px 0', borderRadius: 7 }}
          bodyStyle={permissionRequest
            ? { marginLeft: 0, padding: '0 14px 14px 56px' }
            : { minWidth: 0, marginLeft: 0 }}
        >
          <ModUiParentSite
            sessionId={item.status === 'running' ? '' : modUiSessionId ?? ''}
            surface="desktop"
            component="ToolResult"
            instanceId={`tool-result:${item.id}`}
            props={nativeToolResultProps(item)}
            engineFallback={isOpen ? detailContent : null}
          >
            {isOpen ? detailContent : null}
          </ModUiParentSite>
        </Disclosure>
      ) : (
        <div>
          {/* An empty ToolResult site must not create a flex gap below the call. */}
          <div className="tool-call-line" style={{ minHeight: permissionRequest ? 40 : 28, padding: '2px 0' }}>
            {summary}
          </div>
          {item.status !== 'running' && modUiSessionId && (
            <ModUiParentSite
              sessionId={modUiSessionId}
              surface="desktop"
              component="ToolResult"
              instanceId={`tool-result:${item.id}`}
              props={nativeToolResultProps(item)}
              engineFallback={null}
            />
          )}
        </div>
      )}
    </div>
  );
  return modUiSessionId ? <ModUiParentSite
    sessionId={modUiSessionId}
    surface="desktop"
    component="ToolUse"
    instanceId={`tool-use:${item.id}`}
    props={nativeToolUseProps(item)}
    engineFallback={rowContent}
  >{rowContent}</ModUiParentSite> : rowContent;
});
