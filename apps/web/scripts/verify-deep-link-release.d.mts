/** Preflight association entries against supplied public production certificates. */
export function validateAndroidReleaseAssociations(entries: unknown, verifiedCertificates: Map<string, Set<string>>, variant?: 'all' | 'direct' | 'play'): void;
export function verifyDeepLinkRelease(argv: string[], root?: string): 'all' | 'direct' | 'play';
export function preparePlayAssociations(entries: unknown[], google: unknown,
  certificates: ReadonlyArray<{ fingerprint: string; fingerprint256: string }>): unknown[];
