import type { VoiceOverlayPhase } from '../../shared/voiceOverlay.js';

// The Flow orb of the design prototype (`OrbCanvas`), as on iOS and Android: a
// fluid body with a radial core, drifting inner lights, three membrane rings
// and orbiting particles. A phase settles at its own size; energy shows as
// wobble and particle motion, not as pulsing.

const TAU = Math.PI * 2;

interface Motion { scale: number; breath: number; breathSpeed: number; wobble: number; drift: number; chroma: number; alpha: number }

const LIVE = { chroma: 1, alpha: 1 };
const IDLE: Motion = { scale: 1, breath: 0.03, breathSpeed: 0.9, wobble: 0.1, drift: 0.4, ...LIVE };
const LISTENING: Motion = { scale: 1.05, breath: 0.04, breathSpeed: 1.5, wobble: 0.16, drift: 1, ...LIVE };
const THINKING: Motion = { scale: 1.02, breath: 0.03, breathSpeed: 1.2, wobble: 0.13, drift: 2.2, ...LIVE };
const SPEAKING: Motion = { scale: 1.16, breath: 0.035, breathSpeed: 1.8, wobble: 0.24, drift: 1.2, ...LIVE };
/** Waiting for the user: the same orb, drained of colour and nearly still. */
const DORMANT: Motion = { scale: 0.92, breath: 0.015, breathSpeed: 0.6, wobble: 0.05, drift: 0.12, chroma: 0.22, alpha: 0.6 };

export function orbMotion(phase: VoiceOverlayPhase): Motion {
  switch (phase) {
    case 'listening': case 'recognizing': case 'interrupting': return LISTENING;
    case 'thinking': return THINKING;
    case 'speaking': return SPEAKING;
    case 'paused': case 'failed': case 'configurationRequired': return DORMANT;
    case 'checking': case 'requestingPermission': return IDLE;
  }
}

export class VoiceOrb {
  private time = 0;
  private breath = 0;
  private level = 0;
  private heard = 0;
  private now: Motion = { ...IDLE, scale: 0.6, alpha: 0 };
  private readonly particles = Array.from({ length: 44 }, () => ({
    angle: Math.random() * TAU,
    radius: 0.75 + Math.random() * 0.85,
    speed: (0.15 + Math.random() * 0.5) * (Math.random() < 0.5 ? 1 : -1),
    size: 0.4 + Math.random() * 0.8,
    twinkle: Math.random() * TAU,
  }));

  /** The latest microphone level, 0–1; it fades by itself when no more arrive. */
  hear(level: number): void {
    this.heard = Math.max(this.heard, Math.min(1, Math.sqrt(Math.max(0, level - 0.004) / 0.12)));
  }

  /** Draws one frame; `dt` in seconds. `still` settles at once and draws the phase without motion. */
  draw(ctx: CanvasRenderingContext2D, size: number, phase: VoiceOverlayPhase, dt: number, still: boolean): void {
    const target = orbMotion(phase);
    const now = this.now;
    if (still) {
      this.now = { ...target };
      this.level = 0;
    } else {
      this.time += dt;
      const ease = Math.min(1, dt * 4);
      for (const key of Object.keys(target) as (keyof Motion)[]) now[key] += (target[key] - now[key]) * ease;
      this.breath += dt * now.breathSpeed;
      this.level += (this.heard - this.level) * Math.min(1, dt * 14);
      this.heard *= Math.exp(-dt * 7);
    }
    const { scale, breath, wobble, drift, chroma, alpha } = this.now;
    const voice = target === LISTENING ? this.level : 0;
    const time = this.time;
    const centre = size / 2;
    const R = size * 0.265 * (scale + Math.sin(this.breath) * breath + voice * 0.12);
    const energy = wobble + voice * 0.3;
    const wave = R * (0.05 + energy * 0.24);
    const colour = (lightness: number, c: number, hue: number, a: number) =>
      `oklch(${lightness}% ${c * chroma} ${hue} / ${Math.max(0, Math.min(1, a * alpha))})`;
    // Thinking sweeps slowly from cyan to violet and back.
    const shift = phase === 'thinking' ? Math.sin(time * 1.4) * 34 : 0;

    ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, size, size);

    const halo = ctx.createRadialGradient(centre, centre, R * 0.7, centre, centre, size / 2);
    halo.addColorStop(0, colour(65, 0.19, 255 + shift, 0.42 + voice * 0.3));
    halo.addColorStop(1, colour(60, 0.19, 262 + shift, 0));
    ctx.fillStyle = halo;
    ctx.fillRect(0, 0, size, size);

    ctx.globalCompositeOperation = 'lighter';
    const converge = phase === 'thinking' ? 0.82 : 1;
    for (const particle of this.particles) {
      if (!still) particle.angle += particle.speed * drift * dt;
      const distance = R * particle.radius * converge * (1 + energy * 0.3);
      const glint = 0.4 + 0.6 * (Math.sin(time * 2 + particle.twinkle) * 0.5 + 0.5);
      ctx.fillStyle = colour(86, 0.13, 215 + 65 * (particle.radius - 0.75) + shift, glint * (0.55 + energy * 0.5));
      ctx.beginPath();
      ctx.arc(centre + Math.cos(particle.angle) * distance, centre + Math.sin(particle.angle) * distance,
        particle.size * (0.8 + energy * 0.6), 0, TAU);
      ctx.fill();
    }

    ctx.globalCompositeOperation = 'source-over';
    ctx.save();
    this.blob(ctx, centre, R * 0.94, wave, 0);
    ctx.clip();
    const hue = 250 + 12 * Math.sin(time * 0.5) + shift;
    const core = ctx.createRadialGradient(centre, centre - R * 0.28, R * 0.05, centre, centre, R * 1.15);
    core.addColorStop(0, colour(97, 0.03, hue - 20, 1));
    core.addColorStop(0.32, colour(80, 0.13, hue - 10, 1));
    core.addColorStop(0.7, colour(58, 0.21, hue + 8, 0.95));
    core.addColorStop(1, colour(40, 0.19, hue + 22, 0.75));
    ctx.fillStyle = core;
    ctx.fillRect(0, 0, size, size);
    ctx.globalCompositeOperation = 'lighter';
    [215, 285, 195].forEach((light, index) => {
      const x = centre + Math.cos(time * (0.8 + index * 0.3) + index * 2) * R * 0.35;
      const y = centre + Math.sin(time * (1.1 + index * 0.5) + index) * R * 0.5 * (0.5 + energy);
      const glow = ctx.createRadialGradient(x, y, 0, x, y, R * 0.8);
      glow.addColorStop(0, colour(85, 0.15, light + shift, 0.2 + energy * 0.4));
      glow.addColorStop(1, colour(85, 0.1, light + shift, 0));
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, size, size);
    });
    ctx.restore();

    ctx.globalCompositeOperation = 'lighter';
    [225, 290, 200].forEach((ring, index) => {
      this.blob(ctx, centre, R * (1 + index * 0.08), wave * (1.2 + index * 0.45), index * 2.3);
      ctx.lineWidth = 1.3 - index * 0.3;
      ctx.strokeStyle = colour(84, 0.15, ring + shift, 0.6 - index * 0.14 + energy * 0.3);
      ctx.stroke();
    });

    if (phase === 'thinking') {
      const start = time * 3.2;
      ctx.beginPath();
      ctx.arc(centre, centre, R * 1.36, start, start + Math.PI * 1.1);
      ctx.lineWidth = 1.6;
      ctx.lineCap = 'round';
      ctx.strokeStyle = colour(88, 0.14, 230 + shift, 0.85);
      ctx.stroke();
    }
    ctx.globalCompositeOperation = 'source-over';
  }

  private blob(ctx: CanvasRenderingContext2D, centre: number, base: number, wave: number, seed: number): void {
    const time = this.time;
    ctx.beginPath();
    for (let step = 0; step <= 96; step += 1) {
      const a = (step / 96) * TAU;
      const r = base
        + Math.sin(a * 3 + time * 1.3 + seed) * wave * 0.5
        + Math.sin(a * 5 - time * 1.9 + seed * 1.7) * wave * 0.32
        + Math.sin(a * 2 + time * 0.9 + seed * 0.4) * wave * 0.42
        + Math.sin(a * 7 + time * 2.4) * wave * 0.16;
      ctx.lineTo(centre + Math.cos(a) * r, centre + Math.sin(a) * r);
    }
    ctx.closePath();
  }
}
