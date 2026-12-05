'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { SOUNDS, DEFAULT_PREFS, type NotifyItem, type NotifyPrefs } from '@/lib/notify';
import { playSound, unlockAudioOnGesture, audioReady } from '@/lib/notify-sounds';

/** Как часто спрашиваем сервер «что нового». */
const POLL_MS = 10_000;
/** Другая вкладка уже позвонила об этом сообщении — эта молчит. */
const SEEN_KEY = 'saudabot.notify.seen';

type Permission = NotificationPermission | 'unsupported';
type Toast = NotifyItem & { key: number };

function readSeen() {
  try { return localStorage.getItem(SEEN_KEY) ?? ''; } catch { return ''; }
}
function writeSeen(at: string) {
  try { localStorage.setItem(SEEN_KEY, at); } catch { /* приватный режим */ }
}
const permission = (): Permission => (typeof window !== 'undefined' && 'Notification' in window ? Notification.permission : 'unsupported');
const stripCount = (title: string) => title.replace(/^\(\d+\)\s*/, '');

/**
 * Уведомления о новых сообщениях на любой странице панели: звук, окно на
 * рабочем столе (когда вкладка свёрнута), всплывашка внизу экрана и счётчик
 * в названии вкладки. Кнопка 🔔 в меню — настройки: выключить, мелодия,
 * громкость, о чём уведомлять.
 */
export function Notifier({ open, onClose, onStatus }: {
  /** Окно настроек открыто — кнопка 🔔 живёт в меню (Sidebar). */
  open: boolean;
  onClose: () => void;
  /** Что написать на кнопке: «вкл», «выкл», «без звука». */
  onStatus: (status: { off: boolean; label: string }) => void;
}) {
  const router = useRouter();
  const [prefs, setPrefs] = useState<NotifyPrefs | null>(null);
  const setOpen = (v: boolean) => { if (!v) onClose(); };
  const [perm, setPerm] = useState<Permission>('default');
  const [saved, setSaved] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [toasts, setToasts] = useState<Toast[]>([]);
  const prefsRef = useRef<NotifyPrefs | null>(null);
  prefsRef.current = prefs;
  const since = useRef<string | null>(null);
  const unseen = useRef(0);
  const saveTimer = useRef<number | undefined>(undefined);

  const openConversation = (id: string) => {
    window.focus();
    router.push(`/conversations?id=${id}`);
  };

  // ── Новые сообщения ──
  const deliver = (items: NotifyItem[]) => {
    const p = prefsRef.current;
    if (!p?.enabled || !items.length) return;
    // Клиент, чей диалог уже открыт перед глазами, — не отвлекаем.
    const openId = location.pathname.startsWith('/conversations') ? new URLSearchParams(location.search).get('id') : null;
    const watching = document.visibilityState === 'visible' && document.hasFocus();
    const relevant = items.filter((i) => !(watching && i.conversationId === openId));
    if (!relevant.length) return;

    // Открыто несколько вкладок — звенит и показывает окно только одна.
    const seen = readSeen();
    const fresh = relevant.filter((i) => !seen || i.at > seen);
    if (fresh.length) {
      writeSeen(fresh.at(-1)!.at);
      playSound(p.sound, p.volume);
      if (p.desktop && permission() === 'granted' && !watching) {
        const latest = new Map(fresh.map((i) => [i.conversationId, i]));
        for (const i of [...latest.values()].slice(-3)) {
          try {
            const n = new Notification(i.kind === 'handoff' ? `Нужен менеджер · ${i.customerName}` : i.customerName, {
              body: i.preview, tag: i.conversationId, icon: '/icon.svg',
            });
            n.onclick = () => { openConversation(i.conversationId); n.close(); };
          } catch { /* Android Chrome требует service worker — там хватит звука */ }
        }
      }
    }

    if (document.visibilityState === 'visible') {
      setToasts((prev) => [...prev, ...relevant.map((i, k) => ({ ...i, key: Date.now() + k }))].slice(-3));
    } else {
      unseen.current += relevant.length;
      document.title = `(${unseen.current}) ${stripCount(document.title)}`;
    }
  };

  useEffect(() => {
    setPerm(permission());
    const off = unlockAudioOnGesture();
    let stop = false;
    let timer: number | undefined;
    const tick = async () => {
      try {
        const url = since.current ? `/api/notifications?since=${encodeURIComponent(since.current)}` : '/api/notifications';
        const res = await fetch(url, { cache: 'no-store' });
        if (res.status === 401) { stop = true; return; }
        if (res.ok) {
          const json = (await res.json()) as { now: string; prefs: NotifyPrefs; items: NotifyItem[] };
          if (!since.current) setPrefs(json.prefs);
          else deliver(json.items);
          since.current = json.now;
        }
      } catch { /* сеть моргнула — спросим в следующий раз */ }
      if (!stop) timer = window.setTimeout(tick, POLL_MS);
    };
    void tick();
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      unseen.current = 0;
      document.title = stripCount(document.title);
      setPerm(permission());
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      stop = true;
      window.clearTimeout(timer);
      off();
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Всплывашки внизу исчезают сами.
  useEffect(() => {
    if (!toasts.length) return;
    const t = window.setTimeout(() => setToasts((prev) => prev.slice(1)), 7000);
    return () => window.clearTimeout(t);
  }, [toasts]);

  // ── Настройки ──
  const update = (patch: Partial<NotifyPrefs>) => {
    const next = { ...(prefs ?? DEFAULT_PREFS), ...patch };
    setPrefs(next);
    setSaved('saving');
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(async () => {
      const res = await fetch('/api/notifications', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(next) }).catch(() => null);
      setSaved(res?.ok ? 'saved' : 'error');
    }, 400);
  };

  const askPermission = async () => {
    if (!('Notification' in window)) return;
    const result = await Notification.requestPermission();
    setPerm(result);
    if (result === 'granted') update({ desktop: true });
  };

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  const p = prefs ?? DEFAULT_PREFS;
  const off = prefs !== null && !p.enabled;
  const label = prefs === null ? '' : off ? 'выкл' : p.sound === 'none' ? 'без звука' : 'вкл';
  useEffect(() => { onStatus({ off, label }); }, [off, label]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (open) setSaved('idle'); }, [open]);

  return (
    <>
      {open && (
        <div className="modal-scrim" onClick={() => setOpen(false)}>
          <div className="modal notify-modal" role="dialog" aria-modal="true" aria-label="Уведомления" onClick={(e) => e.stopPropagation()}>
            <div className="spread" style={{ marginBottom: 14 }}>
              <h2 className="card-t" style={{ margin: 0 }}>Уведомления</h2>
              <span className="tiny muted" aria-live="polite">
                {saved === 'saving' ? 'Сохраняю…' : saved === 'saved' ? 'Сохранено' : saved === 'error' ? 'Не сохранилось — попробуйте ещё раз' : ''}
              </span>
            </div>

            <label className="switch-row" style={{ marginBottom: 16 }}>
              <input type="checkbox" checked={p.enabled} onChange={(e) => update({ enabled: e.target.checked })} />
              <span>
                <b>Сообщать о новых сообщениях</b>
                <span className="tiny muted" style={{ display: 'block' }}>Работает, пока панель открыта в браузере — на любой странице.</span>
              </span>
            </label>

            <fieldset className="notify-set" disabled={!p.enabled}>
              <div className="field">
                <span className="label">Звук</span>
                <div className="row" style={{ gap: 8 }}>
                  <select className="input" value={p.sound} onChange={(e) => {
                    const sound = e.target.value as NotifyPrefs['sound'];
                    update({ sound });
                    playSound(sound, p.volume);
                  }}>
                    {SOUNDS.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
                    <option value="none">Без звука</option>
                  </select>
                  <button type="button" className="btn btn-ghost" disabled={p.sound === 'none'} onClick={() => playSound(p.sound, p.volume)}>
                    ▶ Послушать
                  </button>
                </div>
                {!audioReady() && p.sound !== 'none' && (
                  <span className="hint">Браузер включает звук после первого нажатия на странице — просто кликните где угодно.</span>
                )}
              </div>

              {p.sound !== 'none' && (
                <div className="field">
                  <span className="label">Громкость</span>
                  <input type="range" className="notify-vol" min={5} max={100} step={5} value={Math.round(p.volume * 100)}
                         onChange={(e) => update({ volume: Number(e.target.value) / 100 })}
                         onPointerUp={(e) => playSound(p.sound, Number(e.currentTarget.value) / 100)} aria-label="Громкость" />
                </div>
              )}

              <div className="field">
                <label className="switch-row">
                  <input type="checkbox" checked={p.desktop && perm === 'granted'} disabled={perm === 'unsupported' || perm === 'denied'}
                         onChange={(e) => (e.target.checked && perm !== 'granted' ? void askPermission() : update({ desktop: e.target.checked }))} />
                  <span>
                    <b>Окно на рабочем столе</b>
                    <span className="tiny muted" style={{ display: 'block' }}>Когда панель свёрнута или открыта другая программа. Нажмите на окно — откроется диалог.</span>
                  </span>
                </label>
                {perm === 'default' && (
                  <button type="button" className="btn btn-ghost btn-sm" style={{ marginTop: 8 }} onClick={() => void askPermission()}>Разрешить в браузере</button>
                )}
                {perm === 'denied' && (
                  <span className="hint">Браузер запретил уведомления для сайта. Нажмите значок слева от адреса → Уведомления → Разрешить, потом обновите страницу.</span>
                )}
                {perm === 'unsupported' && <span className="hint">Этот браузер не показывает окна уведомлений — останутся звук и всплывашка в панели.</span>}
              </div>

              <div className="field" style={{ marginBottom: 0 }}>
                <span className="label">О чём сообщать</span>
                <label className="switch-row" style={{ marginBottom: 8 }}>
                  <input type="radio" name="notify-scope" checked={p.scope === 'all'} onChange={() => update({ scope: 'all' })} />
                  <span><b>Все сообщения клиентов</b><span className="tiny muted" style={{ display: 'block' }}>Даже если клиенту отвечает бот.</span></span>
                </label>
                <label className="switch-row">
                  <input type="radio" name="notify-scope" checked={p.scope === 'manager'} onChange={() => update({ scope: 'manager' })} />
                  <span><b>Только когда нужен менеджер</b><span className="tiny muted" style={{ display: 'block' }}>Бот передал клиента или диалог уже у менеджера.</span></span>
                </label>
              </div>
            </fieldset>

            <div className="row" style={{ justifyContent: 'flex-end', marginTop: 18 }}>
              <button type="button" className="btn btn-primary" onClick={() => setOpen(false)}>Готово</button>
            </div>
          </div>
        </div>
      )}

      {toasts.length > 0 && !open && (
        <div className="notify-toasts" aria-live="polite">
          {toasts.map((t) => (
            <button key={t.key} type="button" className={`notify-toast ${t.kind === 'handoff' ? 'handoff' : ''}`}
                    onClick={() => { setToasts((prev) => prev.filter((x) => x.key !== t.key)); openConversation(t.conversationId); }}>
              <b>{t.kind === 'handoff' ? `Нужен менеджер · ${t.customerName}` : t.customerName}</b>
              <span>{t.preview}</span>
            </button>
          ))}
        </div>
      )}
    </>
  );
}
