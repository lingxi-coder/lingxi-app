/** Match bridge-server's UUIDv8 request layout with a deterministic random suffix. */
export function toolRequestId(sequence: number): string {
  const prefix = sequence.toString(16).padStart(12, '0');
  return `${prefix.slice(0, 8)}-${prefix.slice(8)}-8000-8000-000000000001`;
}
