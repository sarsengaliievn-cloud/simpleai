'use client';

import { useEffect, useRef, useState } from 'react';

/**
 * Запись голосового с микрофона. Chrome и Edge пишут WebM, Firefox — Ogg,
 * Safari — MP4; сервер сам приводит WebM к голосовому WhatsApp (Ogg/Opus).
 */
const TYPES = ['audio/ogg;codecs=opus', 'audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];

/** Дольше 5 минут голосовое никто не слушает — запись останавливается и уходит сама. */
export const VOICE_MAX_SEC = 300;

export type Voice = { blob: Blob; mime: string; seconds: number };

export function voiceFileName(mime: string) {
  return mime.includes('ogg') ? 'voice.ogg' : mime.includes('mp4') ? 'voice.m4a' : 'voice.webm';
}

export function useVoiceRecorder(onLimit: (voice: Voice) => void) {
  const [state, setState] = useState<'idle' | 'starting' | 'recording'>('idle');
  const [seconds, setSeconds] = useState(0);
  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const chunks = useRef<Blob[]>([]);
  const startedAt = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  const limit = useRef(onLimit);
  limit.current = onLimit;

  // Микрофон отпускаем сразу: иначе в браузере горит значок записи.
  const release = () => {
    window.clearInterval(timer.current);
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
    recorder.current = null;
    setState('idle');
    setSeconds(0);
  };

  const stop = () => new Promise<Voice | null>((resolve) => {
    const r = recorder.current;
    if (!r || r.state === 'inactive') { release(); resolve(null); return; }
    const secs = (Date.now() - startedAt.current) / 1000;
    r.onstop = () => {
      const mime = r.mimeType || chunks.current[0]?.type || 'audio/webm';
      const blob = new Blob(chunks.current, { type: mime });
      chunks.current = [];
      release();
      resolve(blob.size ? { blob, mime, seconds: secs } : null);
    };
    r.stop();
  });

  const cancel = () => {
    const r = recorder.current;
    if (r && r.state !== 'inactive') {
      r.onstop = null;
      r.ondataavailable = null;
      r.stop();
    }
    chunks.current = [];
    release();
  };

  /** Включить микрофон и начать запись. Вернёт текст ошибки, если не вышло. */
  const start = async (): Promise<string | null> => {
    if (typeof MediaRecorder === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      return 'Этот браузер не умеет записывать голос — откройте панель в Chrome, Edge или Safari.';
    }
    setState('starting');
    try {
      const s = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      stream.current = s;
      const mimeType = TYPES.find((t) => MediaRecorder.isTypeSupported(t));
      const r = new MediaRecorder(s, mimeType ? { mimeType, audioBitsPerSecond: 32_000 } : undefined);
      chunks.current = [];
      r.ondataavailable = (e) => { if (e.data.size) chunks.current.push(e.data); };
      r.start(500);
      recorder.current = r;
      startedAt.current = Date.now();
      setSeconds(0);
      setState('recording');
      timer.current = window.setInterval(() => {
        const secs = Math.floor((Date.now() - startedAt.current) / 1000);
        setSeconds(secs);
        if (secs >= VOICE_MAX_SEC) void stop().then((v) => v && limit.current(v));
      }, 250);
      return null;
    } catch (e) {
      release();
      const name = (e as DOMException)?.name;
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        return 'Нет доступа к микрофону. Разрешите его: значок слева от адреса сайта → Микрофон → Разрешить.';
      }
      if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'Микрофон не найден — подключите его и попробуйте снова.';
      if (name === 'NotReadableError') return 'Микрофон занят другой программой (звонок, Zoom) — закройте её и попробуйте снова.';
      return 'Не удалось включить микрофон.';
    }
  };

  // Ушли со страницы посреди записи — микрофон выключаем.
  useEffect(() => () => cancel(), []); // eslint-disable-line react-hooks/exhaustive-deps

  return { state, seconds, start, stop, cancel };
}
