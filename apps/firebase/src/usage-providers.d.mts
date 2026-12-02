import type { UsageProvider } from '../../../packages/usage/model';
export function reportingProvider(
  baseUrl: unknown,
  protocol: unknown,
): (UsageProvider & { reporting: NonNullable<UsageProvider['reporting']> }) | null;
