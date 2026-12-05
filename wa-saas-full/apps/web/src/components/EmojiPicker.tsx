'use client';

import { useEffect, useRef, useState } from 'react';

/** Набор под переписку магазина: улыбки, жесты, обувь, доставка, оплата. */
const GROUPS: Array<{ title: string; items: string[] }> = [
  { title: 'Часто', items: ['😊', '🙏', '👍', '❤️', '😍', '🔥', '✅', '👌', '🤝', '🎁', '💯', '😉'] },
  {
    title: 'Смайлы',
    items: ['😀', '😃', '😄', '😁', '😆', '😅', '😂', '🤣', '🙂', '😇', '😌', '🥰', '😘', '😋', '😎', '🤩', '🥳', '🤗', '🤔', '🤭', '😏', '😐', '🙄', '😬', '😔', '😢', '😭', '😤', '😱', '😴', '🤷', '🤦'],
  },
  { title: 'Жесты', items: ['👍', '👎', '👌', '✌️', '🤞', '👏', '🙌', '🙏', '🤝', '💪', '👋', '☝️', '👉', '👇', '🫶', '✍️'] },
  {
    title: 'Символы',
    items: ['❤️', '🧡', '💛', '💚', '💙', '💜', '🤍', '🖤', '💯', '✅', '❌', '⚠️', '❗', '❓', '⭐', '🌟', '✨', '🔥', '🎉', '🎁'],
  },
  {
    title: 'Магазин',
    items: ['👟', '👞', '👢', '🥾', '👠', '👡', '🧦', '👜', '🛍️', '🛒', '📦', '🚚', '🏬', '💳', '💰', '🏷️', '📍', '📞', '⏰', '📅', '📸', '❄️', '☀️', '🍂'],
  },
];

const RECENT_KEY = 'saudabot.emoji.recent';

function readRecent(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 12) : [];
  } catch {
    return [];
  }
}

/**
 * Кнопка 😊 и панель смайликов над полем ввода. Смайлик вставляется туда,
 * где стоит курсор; панель остаётся открытой — можно выбрать несколько.
 * Нажатия не забирают фокус у поля ввода.
 */
export function EmojiPicker({ onPick, disabled }: { onPick: (emoji: string) => void; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const [recent, setRecent] = useState<string[]>([]);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setRecent(readRecent());
    const onDown = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const pick = (emoji: string) => {
    onPick(emoji);
    const next = [emoji, ...recent.filter((x) => x !== emoji)].slice(0, 12);
    setRecent(next);
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(next)); } catch { /* приватный режим — без «недавних» */ }
  };

  const groups = recent.length ? [{ title: 'Недавние', items: recent }, ...GROUPS.slice(1)] : GROUPS;

  return (
    <div ref={root} className="emoji-wrap">
      <button type="button" className="btn btn-ghost compose-icon" title="Смайлики" aria-label="Смайлики" aria-expanded={open}
              disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={() => setOpen((v) => !v)}>
        😊
      </button>
      {open && (
        <div className="emoji-pop" role="dialog" aria-label="Смайлики">
          {groups.map((g) => (
            <div key={g.title}>
              <div className="emoji-t">{g.title}</div>
              <div className="emoji-grid">
                {g.items.map((e, i) => (
                  <button key={`${e}-${i}`} type="button" className="emoji-b" onMouseDown={(ev) => ev.preventDefault()} onClick={() => pick(e)}>
                    {e}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
