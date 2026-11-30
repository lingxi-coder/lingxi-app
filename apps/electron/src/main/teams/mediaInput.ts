import { execFile } from 'node:child_process';
import type { TeamModelRoute } from './privateStore.js';

/** The codec and the selected model must both support the modality. */
export function teamModelAcceptsMedia(route: TeamModelRoute, mime: string): boolean {
  const models = route.model_profile.models;
  if (!Array.isArray(models)) return false;
  const model = models.find(row => row?.request_model === route.model_id);
  const input = model?.metadata?.inputModalities;
  if (!Array.isArray(input)) return false;
  if (mime === 'audio/wav') {
    return input.includes('audio') && ['gemini_generate_content', 'open_ai_chat'].includes(route.model_protocol);
  }
  if (mime === 'video/mp4' && input.includes('video')) {
    return route.model_protocol === 'gemini_generate_content'
      || (route.model_protocol === 'open_ai_chat' && route.model_profile.provider_id === 'minimax'
        && ['minimax-m3', 'minimax-m3.1-flash-preview'].includes(route.model_id.toLowerCase()));
  }
  return false;
}

const probes = new Map<string, Promise<boolean>>();
export function workerAcceptsTeamMedia(worker: string): Promise<boolean> {
  let probe = probes.get(worker);
  if (!probe) {
    probe = new Promise(resolve => {
      const child = execFile(worker, ['--team-media-attachments'], { timeout: 10_000, maxBuffer: 512 }, (error, stdout) => {
        // A cold signature check, interrupted process, or missing executable can
        // clear up before the next heartbeat. Only a worker answer is durable.
        if (error && typeof error.code !== 'number') probes.delete(worker);
        resolve(!error && stdout.trim() === 'team-media-attachments-v1');
      });
      child.stdin?.end();
    });
    probes.set(worker, probe);
  }
  return probe;
}
