import { OAuth2Client } from 'google-auth-library';

// The audience is specific to one operation, so a cleanup invocation is never
// interchangeable with a renderer request.
export function verifyStageWorkload(audience, email, client = new OAuth2Client()) {
  if (!audience?.startsWith('https://') || !email?.endsWith('.iam.gserviceaccount.com')) throw Error('Missing workload identity');
  return async value => {
    const match = /^Bearer ([^\s]+)$/u.exec(value ?? '');
    if (!match) return false;
    try {
      const ticket = await client.verifyIdToken({ idToken: match[1], audience });
      const claims = ticket.getPayload();
      return claims?.email_verified === true && claims.email === email;
    } catch { return false; }
  };
}
