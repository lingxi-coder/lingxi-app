/** UTF-16 ordinal UID order, NUL-separated UTF-8 fields, full SHA-256 in base64url. */
export async function teamDirectId(teamId: string, firstUid: string, secondUid: string): Promise<string> {
  const pair = [firstUid, secondUid].sort();
  const bytes = new TextEncoder().encode([teamId, ...pair].join('\0'));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return 'dm_' + btoa(String.fromCharCode(...hash)).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}
