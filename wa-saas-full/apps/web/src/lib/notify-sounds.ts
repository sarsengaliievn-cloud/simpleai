'use client';

import type { SoundId } from './notify';

/**
 * Звуки уведомлений рисуем синтезатором браузера (Web Audio): никаких файлов,
 * мгновенно и одинаково на всех компьютерах.
 *
 * Браузер не даёт играть звук, пока человек ни разу не нажал на странице, —
 * поэтому звук «разблокируется» первым кликом или нажатием клавиши.
 */
let ctx: AudioContext | null = null;

function audio() {
  if (typeof window === 'undefined') return null;
  const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AC) return null;
  ctx ??= new AC();
  return ctx;
}

/** Повесить один раз: после первого клика звук начинает работать. */
export function unlockAudioOnGesture() {
  const unlock = () => {
    const c = audio();
    if (c && c.state === 'suspended') void c.resume();
    window.removeEventListener('pointerdown', unlock);
    window.removeEventListener('keydown', unlock);
  };
  window.addEventListener('pointerdown', unlock);
  window.addEventListener('keydown', unlock);
  return () => {
    window.removeEventListener('pointerdown', unlock);
    window.removeEventListener('keydown', unlock);
  };
}

export const audioReady = () => ctx?.state === 'running';

type Note = { f: number; at: number; dur: number; type?: OscillatorType; gain?: number; slideTo?: number };

const MELODY: Record<SoundId, Note[]> = {
  // Две высокие ноты вверх — как в мессенджерах.
  chime: [{ f: 1318.5, at: 0, dur: 0.22 }, { f: 1760, at: 0.11, dur: 0.35 }],
  // Динь-дон: вниз, длиннее.
  ding: [{ f: 880, at: 0, dur: 0.45, type: 'triangle' }, { f: 659.3, at: 0.22, dur: 0.6, type: 'triangle' }],
  // Короткий щелчок с падением тона.
  pop: [{ f: 900, at: 0, dur: 0.09, slideTo: 380, gain: 1.2 }],
  // Звонок: основной тон и обертон, долгое затухание.
  bell: [{ f: 1046.5, at: 0, dur: 1.1, type: 'triangle' }, { f: 2093, at: 0, dur: 0.6, gain: 0.35 }, { f: 1046.5, at: 0.28, dur: 0.9, type: 'triangle', gain: 0.6 }],
  // Мягкий: низко и спокойно.
  soft: [{ f: 523.3, at: 0, dur: 0.35 }, { f: 659.3, at: 0.16, dur: 0.45 }],
};

/** Сыграть мелодию. Вернёт false, если браузер пока не разрешил звук. */
export function playSound(sound: SoundId | 'none', volume: number) {
  if (sound === 'none') return true;
  const c = audio();
  if (!c) return false;
  if (c.state === 'suspended') void c.resume();
  if (c.state !== 'running') return false;
  const t0 = c.currentTime + 0.02;
  const master = c.createGain();
  master.gain.value = Math.max(0, Math.min(1, volume)) * 0.35;
  master.connect(c.destination);
  for (const n of MELODY[sound]) {
    const osc = c.createOscillator();
    const g = c.createGain();
    osc.type = n.type ?? 'sine';
    osc.frequency.setValueAtTime(n.f, t0 + n.at);
    if (n.slideTo) osc.frequency.exponentialRampToValueAtTime(n.slideTo, t0 + n.at + n.dur);
    // Быстрая атака и плавное затухание — без щелчков в динамике.
    g.gain.setValueAtTime(0.0001, t0 + n.at);
    g.gain.exponentialRampToValueAtTime(n.gain ?? 1, t0 + n.at + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + n.at + n.dur);
    osc.connect(g).connect(master);
    osc.start(t0 + n.at);
    osc.stop(t0 + n.at + n.dur + 0.05);
  }
  return true;
}
