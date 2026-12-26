import type { VoiceOverlayPageApi } from '../../preload/voiceOverlay.js';
import type { VoiceOverlayAction, VoiceOverlayPhase } from '../../shared/voiceOverlay.js';
import { VoiceOrb } from './orb.js';

const api = (window as unknown as { voiceOverlay: VoiceOverlayPageApi }).voiceOverlay;
const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const button = (id: string, action: VoiceOverlayAction) => {
  const node = element<HTMLButtonElement>(id);
  node.addEventListener('click', () => api.press(action));
  return node;
};

const panel = element('panel');
const title = element('title');
const status = element('status');
const detail = element('detail');
const canvas = element<HTMLCanvasElement>('canvas');
const orbButton = button('orb', 'orb');
const retry = button('retry', 'retry');
const settings = button('settings', 'settings');
const close = button('close', 'close');

const orb = new VoiceOrb();
const context = canvas.getContext('2d')!;
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
let phase: VoiceOverlayPhase = 'requestingPermission';
let frame = 0;
let last = 0;

function paint(timestamp: number): void {
  frame = 0;
  const size = canvas.clientWidth;
  const pixels = Math.round(size * window.devicePixelRatio);
  if (canvas.width !== pixels) canvas.width = canvas.height = pixels;
  context.setTransform(pixels / size, 0, 0, pixels / size, 0, 0);
  orb.draw(context, size, phase, Math.min(0.05, Math.max(0, (timestamp - last) / 1000)), reducedMotion.matches);
  last = timestamp;
  if (!reducedMotion.matches) schedule();
}

function schedule(): void {
  if (!frame) frame = requestAnimationFrame(paint);
}

function label(node: HTMLElement, text: string): void {
  node.setAttribute('aria-label', text);
  node.title = text;
}

api.onLevel(level => orb.hear(level));
api.onView(view => {
  panel.classList.toggle('shown', view !== null);
  if (!view) return;
  phase = view.phase;
  document.documentElement.lang = view.language;
  panel.dataset['phase'] = phase;
  panel.setAttribute('aria-label', view.label);
  status.textContent = view.status;
  title.textContent = view.title;
  detail.textContent = view.detail;
  detail.setAttribute('role', phase === 'failed' ? 'alert' : 'status');
  label(orbButton, view.orbLabel);
  orbButton.disabled = !view.orbEnabled;
  retry.textContent = view.retryLabel;
  retry.hidden = !view.retryVisible;
  label(settings, view.settingsLabel);
  label(close, view.closeLabel);
  schedule();
});
reducedMotion.addEventListener('change', schedule);
