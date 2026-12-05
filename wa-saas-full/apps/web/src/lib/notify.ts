/**
 * Настройки уведомлений сотрудника. Общий модуль для сервера и браузера —
 * без серверных импортов.
 */

export const SOUNDS = [
  { id: 'chime', label: 'Колокольчик' },
  { id: 'ding', label: 'Динь-дон' },
  { id: 'pop', label: 'Щелчок' },
  { id: 'bell', label: 'Звонок' },
  { id: 'soft', label: 'Мягкий' },
] as const;
export type SoundId = (typeof SOUNDS)[number]['id'];

export type NotifyPrefs = {
  /** Главный выключатель. */
  enabled: boolean;
  /** Мелодия или «none» — без звука. */
  sound: SoundId | 'none';
  /** Громкость 0..1. */
  volume: number;
  /** Всплывающее окно на рабочем столе (если браузер разрешил). */
  desktop: boolean;
  /** all — все сообщения клиентов; manager — только где нужен менеджер. */
  scope: 'all' | 'manager';
};

export const DEFAULT_PREFS: NotifyPrefs = { enabled: true, sound: 'chime', volume: 0.7, desktop: true, scope: 'all' };

/** Из JSON базы или запроса — только известные поля и значения. */
export function normalizePrefs(raw: unknown): NotifyPrefs {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const sound = r.sound === 'none' || SOUNDS.some((s) => s.id === r.sound) ? (r.sound as NotifyPrefs['sound']) : DEFAULT_PREFS.sound;
  const volume = typeof r.volume === 'number' && Number.isFinite(r.volume) ? Math.min(1, Math.max(0.05, r.volume)) : DEFAULT_PREFS.volume;
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : DEFAULT_PREFS.enabled,
    sound,
    volume,
    desktop: typeof r.desktop === 'boolean' ? r.desktop : DEFAULT_PREFS.desktop,
    scope: r.scope === 'manager' ? 'manager' : 'all',
  };
}

export type NotifyItem = {
  id: string;
  conversationId: string;
  /** message — клиент написал; handoff — бот передал клиента менеджеру. */
  kind: 'message' | 'handoff';
  customerName: string;
  preview: string;
  at: string;
};
