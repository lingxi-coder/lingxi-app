export function chatCron(expression: string, timeZone: string): {
  next(after: number): number;
  latest(through: number): number;
};
export function dueChatScheduleSlot(plan: { dispatchAt: number; nextRunAt: number; pendingFor?: number },
  now: number, calendar: () => ReturnType<typeof chatCron>): number | null | undefined;
