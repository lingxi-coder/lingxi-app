import type { ClientEvent } from '@lingxi/bridge-client';

// A terminal API failure can still have an end_turn outcome.
export function isTerminalModelError(event: ClientEvent): boolean {
  return event.type === 'terminal_api_error'
    || ((event.type === 'message_complete' || event.type === 'turn_ended') && event.stop_reason === 'model_error');
}
