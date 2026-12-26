/** Session teardown can race an invoke. Electron logs every rejected handler,
 * so carry only these expected cancellations across IPC as data and reject
 * at the preload boundary. Validation, transport and tool errors still throw. */
export class SessionInterruptedError extends Error {}

type SessionReply<T> = { value: T } | { interrupted: string };

export async function sessionReply<T>(run: () => Promise<T>): Promise<SessionReply<T>> {
  try {
    return { value: await run() };
  } catch (error) {
    if (error instanceof SessionInterruptedError) return { interrupted: error.message };
    throw error;
  }
}

export function unwrapSessionReply<T>(reply: SessionReply<T>): T {
  if ('interrupted' in reply) throw new SessionInterruptedError(reply.interrupted);
  return reply.value;
}
