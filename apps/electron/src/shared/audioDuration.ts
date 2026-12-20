export const audioDurationOptions = [15, 30, 60, 120, 180, 300, 600] as const;
export const defaultAudioDurationSeconds = 600;
export const listenCompletionAllowanceMs = 150_000;

export function isAudioDuration(value: unknown): value is number {
  return audioDurationOptions.some(seconds => seconds === value);
}
