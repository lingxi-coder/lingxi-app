export const REQUIRES_CODE_REASON = /^\s*(?:Error:\s*)?local_app_development_requires_code(?=$|[\s:])/;

export function localAppToolRequiresCode(tool: string, status: string, ...parts: Array<string | undefined>): boolean {
  return /^local_?app$/i.test(tool) && status === 'error' && parts.some(part => part !== undefined && REQUIRES_CODE_REASON.test(part));
}
