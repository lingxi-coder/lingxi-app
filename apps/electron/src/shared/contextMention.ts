export type ContextMention = { kind: 'skill' | 'plugin' | 'file' | 'folder'; name: string; target: string };

function string(value: unknown): string {
  return typeof value === 'string' && !/[\u0000-\u001f\u007f]/.test(value) ? value : '';
}

/** A complete, recoverable hyperlink, restricted to known reference types. */
export function contextMentionHref(mention: ContextMention): string {
  const query = new URLSearchParams({ name: mention.name, target: mention.target });
  return `lingxi-mention://${mention.kind}?${query}`;
}

export function parseContextMentionHref(href: string): ContextMention | null {
  try {
    const url = new URL(href);
    const kind = url.hostname;
    const name = url.searchParams.get('name') ?? '';
    const target = url.searchParams.get('target') ?? '';
    if (url.protocol !== 'lingxi-mention:' || (kind !== 'skill' && kind !== 'plugin' && kind !== 'file' && kind !== 'folder')
      || url.username || url.password || url.port || url.pathname || url.hash
      || !string(name) || !string(target) || name.length > 512 || target.length > 4096) return null;
    return { kind, name, target };
  } catch { return null; }
}

export function contextMentionMarkdown(mention: ContextMention): string {
  const label = mention.name.replace(/[\\[\]]/g, '\\$&');
  // Keep the full human-readable target in the title as well as the URI, so
  // the engine can resolve the reference without relying on display labels.
  const target = mention.target.replace(/[\\"]/g, '\\$&');
  return `[@${label}](${contextMentionHref(mention)} "${target}")`;
}
