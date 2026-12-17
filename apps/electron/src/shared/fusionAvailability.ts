import enabled from '../../../../config/fusion-enabled.json';

// Shared with the CLI and bridge. Stored user/project strategies are independent
// of product availability and must survive a disabled build.
export const FUSION_AVAILABLE = enabled === true;

export function unavailableFusionCommand(raw: string): boolean {
  return !FUSION_AVAILABLE && /^\s*\/fusion(?:\s|$)/i.test(raw);
}

export function availableCatalogEntry(entry: { name: string }): boolean {
  return FUSION_AVAILABLE || entry.name.toLowerCase() !== 'fusion';
}
