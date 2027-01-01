export type SoundEffect =
  | "connect"
  | "disconnect"
  | "transferComplete"
  | "alert"
  | "error";

const EFFECT_COOLDOWN_MS = 350;

let audioCtx: AudioContext | null = null;
let soundsEnabled = true;
const lastPlayedAt = new Map<SoundEffect, number>();

type WebkitWindow = Window & {
  webkitAudioContext?: typeof AudioContext;
};

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (audioCtx) return audioCtx;
  const Ctor =
    window.AudioContext ?? (window as WebkitWindow).webkitAudioContext ?? null;
  if (!Ctor) return null;
  try {
    audioCtx = new Ctor();
    return audioCtx;
  } catch {
    return null;
  }
}

export function setSoundsEnabled(enabled: boolean): void {
  soundsEnabled = enabled;
}

interface ToneSpec {
  freq: number;
  delay: number;
  duration: number;
  type: OscillatorType;
  gain: number;
}

function scheduleTone(
  ctx: AudioContext,
  destination: AudioNode,
  spec: ToneSpec,
): void {
  const start = ctx.currentTime + spec.delay;
  const end = start + spec.duration;

  const osc = ctx.createOscillator();
  const env = ctx.createGain();
  osc.type = spec.type;
  osc.frequency.setValueAtTime(spec.freq, start);

  // Soft 8ms attack and exponential decay to avoid clicks.
  env.gain.setValueAtTime(0.0001, start);
  env.gain.linearRampToValueAtTime(spec.gain, start + 0.008);
  env.gain.exponentialRampToValueAtTime(0.0001, end);

  osc.connect(env);
  env.connect(destination);

  osc.start(start);
  osc.stop(end + 0.01);
}

function renderEffect(ctx: AudioContext, effect: SoundEffect): void {
  switch (effect) {
    case "connect": {
      // Warm rising fifth (C5 -> G5)
      scheduleTone(ctx, ctx.destination, {
        freq: 523.25,
        delay: 0,
        duration: 0.14,
        type: "sine",
        gain: 0.12,
      });
      scheduleTone(ctx, ctx.destination, {
        freq: 783.99,
        delay: 0.09,
        duration: 0.22,
        type: "sine",
        gain: 0.13,
      });
      break;
    }
    case "disconnect": {
      // Gentle descending interval (A4 -> D4)
      scheduleTone(ctx, ctx.destination, {
        freq: 440.0,
        delay: 0,
        duration: 0.13,
        type: "sine",
        gain: 0.11,
      });
      scheduleTone(ctx, ctx.destination, {
        freq: 293.66,
        delay: 0.09,
        duration: 0.2,
        type: "sine",
        gain: 0.1,
      });
      break;
    }
    case "transferComplete": {
      // Crisp ascending triad chime (D5 -> F#5 -> A5)
      scheduleTone(ctx, ctx.destination, {
        freq: 587.33,
        delay: 0,
        duration: 0.11,
        type: "sine",
        gain: 0.1,
      });
      scheduleTone(ctx, ctx.destination, {
        freq: 739.99,
        delay: 0.07,
        duration: 0.12,
        type: "sine",
        gain: 0.11,
      });
      scheduleTone(ctx, ctx.destination, {
        freq: 880.0,
        delay: 0.14,
        duration: 0.24,
        type: "sine",
        gain: 0.12,
      });
      break;
    }
    case "alert": {
      // Clear two-pulse attention chime (E5 -> A5)
      scheduleTone(ctx, ctx.destination, {
        freq: 659.25,
        delay: 0,
        duration: 0.12,
        type: "triangle",
        gain: 0.11,
      });
      scheduleTone(ctx, ctx.destination, {
        freq: 880.0,
        delay: 0.11,
        duration: 0.19,
        type: "sine",
        gain: 0.12,
      });
      break;
    }
    case "error": {
      // Soft low two-tone error cue with gentle lowpass filter (A3 -> E3)
      const filter = ctx.createBiquadFilter();
      filter.type = "lowpass";
      filter.frequency.setValueAtTime(700, ctx.currentTime);
      filter.connect(ctx.destination);

      scheduleTone(ctx, filter, {
        freq: 220.0,
        delay: 0,
        duration: 0.15,
        type: "triangle",
        gain: 0.15,
      });
      scheduleTone(ctx, filter, {
        freq: 164.81,
        delay: 0.12,
        duration: 0.24,
        type: "triangle",
        gain: 0.14,
      });
      break;
    }
  }
}

export function playSound(
  effect: SoundEffect,
  options?: { force?: boolean },
): void {
  const force = Boolean(options?.force);
  if (!force && !soundsEnabled) return;

  if (!force) {
    const now = Date.now();
    const prev = lastPlayedAt.get(effect) ?? 0;
    if (now - prev < EFFECT_COOLDOWN_MS) return;
    lastPlayedAt.set(effect, now);
  }

  const ctx = getAudioContext();
  if (!ctx) return;

  const trigger = () => {
    try {
      renderEffect(ctx, effect);
    } catch {
      // Ignore audio scheduling errors in restricted WebViews.
    }
  };

  if (ctx.state === "suspended") {
    ctx.resume().then(trigger).catch(() => {});
  } else {
    trigger();
  }
}
