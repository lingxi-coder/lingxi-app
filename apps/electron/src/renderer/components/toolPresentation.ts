import { tr } from '../i18n/locale';
import { toolDisplayHeader, type ToolRunItem } from '../model/runItem';
import { PRESENTED_VERBS, toolGroupSummary as summarize } from '../model/toolGrouping';
export { toolImages, isImageInspectionTool, isTaskProgressTool, isTaskCoordinationTool, transcriptToolKey, transcriptToolGroupingKey } from '../model/toolGrouping';

export function toolGroupSummary(tools: readonly ToolRunItem[], localize: (key: string) => string = tr): string {
  return summarize(tools, localize);
}

/** Change presentation using the engine header; never reconstruct it from raw input. */
export function toolRowPresentation(item: ToolRunItem) {
  const view = toolDisplayHeader(item);
  if (item.tool === 'LocalApp') {
    const argument = view.primary || (item.status === 'error' ? undefined : item.result?.headline) || '';
    return { action: tr('chat_local_app_kind'), argument, displayArgument: argument.replace(/\s+/g, ' '), file: false, qualifier: view.qualifier };
  }
  const argument = view.primary || (view.verb === 'shell' ? view.sub_line?.text : undefined);
  if (!PRESENTED_VERBS.has(view.verb) || !argument) return null;
  const file = ['read', 'update', 'create'].includes(view.verb);
  return {
    action: tr(`desktop_ui_tool_${view.verb}_${item.status}`),
    argument,
    displayArgument: file ? argument.split(/[\\/]/).filter(Boolean).at(-1) || argument : argument,
    file,
    qualifier: view.qualifier,
  };
}
