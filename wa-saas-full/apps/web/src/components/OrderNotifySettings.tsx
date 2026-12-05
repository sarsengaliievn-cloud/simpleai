'use client';

import { useRef, useState, useTransition } from 'react';
import {
  NOTIFY_STATUSES, NOTIFY_STATUS_LABEL, ORDER_PLACEHOLDERS, DEFAULT_ORDER_NOTIFY, renderOrderMessage,
  type NotifyStatus, type OrderNotifySettings, type OrderPlaceholder,
} from '@wa/core/src/order-notify-text';
import { saveOrderNotifyAction } from '@/app/settings/actions';

type Template = { id: string; title: string; variables: string[] };

/** Пример заказа для предпросмотра. */
const SAMPLE: Record<OrderPlaceholder, string> = {
  имя: 'Айгерим', номер: '№148', товары: 'Ботинки Арктика, р. 38', сумма: '38 900 ₸', город: 'Астана',
  доставка: 'Казпочта', трек: 'RR123456789KZ', ссылка: 'https://track.kazpost.kz/RR123456789KZ',
};
const HINT: Record<NotifyStatus, string> = {
  paid: 'Склад поставил «Оплачен».',
  assembled: 'Склад поставил «Собран».',
  shipped: 'Склад поставил «Отправлен». Трек и ссылку склад присылает сам — строка без них не уйдёт.',
};

/**
 * Сообщения клиенту при смене статуса заказа в складе. Тексты на двух языках —
 * бот выбирает тот, на котором писал клиент. Шаблон — на случай, когда с
 * последнего сообщения клиента прошло больше 24 часов.
 */
export function OrderNotifySettings({ initial, templates }: { initial: OrderNotifySettings; templates: Template[] }) {
  const [s, setS] = useState(initial);
  const [state, setState] = useState<{ kind: 'idle' | 'saved' | 'error'; text?: string }>({ kind: 'idle' });
  const [pending, start] = useTransition();
  const focused = useRef<{ st: NotifyStatus; lang: 'ru' | 'kk'; el: HTMLTextAreaElement } | null>(null);

  const patch = (st: NotifyStatus, p: Partial<OrderNotifySettings[NotifyStatus]>) => {
    setS((prev) => ({ ...prev, [st]: { ...prev[st], ...p } }));
    setState({ kind: 'idle' });
  };

  /** Подстановка — туда, где стоит курсор в тексте этого статуса. */
  const insert = (st: NotifyStatus, key: OrderPlaceholder) => {
    const f = focused.current;
    const lang = f?.st === st ? f.lang : 'ru';
    const el = f?.st === st ? f.el : null;
    const value = s[st][lang];
    const piece = `{${key}}`;
    const from = el?.selectionStart ?? value.length;
    const to = el?.selectionEnd ?? value.length;
    patch(st, { [lang]: value.slice(0, from) + piece + value.slice(to) });
    requestAnimationFrame(() => { if (el) { el.focus(); el.setSelectionRange(from + piece.length, from + piece.length); } });
  };

  const save = () => start(async () => {
    const r = await saveOrderNotifyAction(s).catch(() => ({ ok: false as const, error: 'Не удалось сохранить — попробуйте ещё раз' }));
    setState(r.ok ? { kind: 'saved' } : { kind: 'error', text: r.error });
  });

  return (
    <section className="card card-p" style={{ marginBottom: 16 }} id="order-notify">
      <div style={{ fontWeight: 700, marginBottom: 4 }}>Сообщения клиенту о заказе</div>
      <p className="small muted" style={{ marginBottom: 14, maxWidth: '72ch' }}>
        Склад меняет статус заказа — бот сам пишет клиенту в WhatsApp на том языке, на котором клиент писал.
        Один раз на каждый статус; если статус вернули назад — не пишет. Старые заказы («Отправить за 30 дней») не трогает.
      </p>

      <div className="onotify-list">
        {NOTIFY_STATUSES.map((st) => {
          const conf = s[st];
          const tpl = templates.find((t) => t.id === conf.templateId);
          return (
            <div key={st} className={`onotify ${conf.enabled ? '' : 'off'}`}>
              <label className="switch-row">
                <input type="checkbox" checked={conf.enabled} onChange={(e) => patch(st, { enabled: e.target.checked })} />
                <span><b>{NOTIFY_STATUS_LABEL[st]}</b><span className="tiny muted" style={{ display: 'block' }}>{HINT[st]}</span></span>
              </label>

              {conf.enabled && (
                <>
                  <div className="onotify-texts">
                    {(['ru', 'kk'] as const).map((lang) => (
                      <label key={lang} className="field" style={{ marginBottom: 0 }}>
                        <span className="label">{lang === 'ru' ? 'По-русски' : 'Қазақша'}</span>
                        <textarea className="textarea onotify-ta" value={conf[lang]} rows={5}
                                  onFocus={(e) => { focused.current = { st, lang, el: e.currentTarget }; }}
                                  onChange={(e) => patch(st, { [lang]: e.target.value })} />
                        <span className="onotify-preview" aria-label="Так увидит клиент">{renderOrderMessage(conf[lang] || conf.ru, SAMPLE) || '—'}</span>
                      </label>
                    ))}
                  </div>

                  <div className="onotify-chips" aria-label="Вставить в текст">
                    <span className="tiny muted">Вставить:</span>
                    {ORDER_PLACEHOLDERS.map((k) => (
                      <button key={k} type="button" className="chip" onMouseDown={(e) => e.preventDefault()} onClick={() => insert(st, k)}>{`{${k}}`}</button>
                    ))}
                    <button type="button" className="btn btn-quiet btn-sm" style={{ marginLeft: 'auto' }}
                            onClick={() => patch(st, { ru: DEFAULT_ORDER_NOTIFY[st].ru, kk: DEFAULT_ORDER_NOTIFY[st].kk })}>
                      Текст по умолчанию
                    </button>
                  </div>

                  <label className="field" style={{ margin: '12px 0 0' }}>
                    <span className="label">Если клиент не писал больше 24 часов</span>
                    <select className="input" value={conf.templateId ?? ''} onChange={(e) => patch(st, { templateId: e.target.value || null })}>
                      <option value="">Не отправлять</option>
                      {templates.map((t) => <option key={t.id} value={t.id}>Шаблон «{t.title}»</option>)}
                    </select>
                    <span className="hint">
                      {tpl
                        ? `Поля шаблона заполнятся сами по названию: ${tpl.variables.length ? tpl.variables.join(', ') : 'полей нет'}. Чего нет в заказе — будет прочерк.`
                        : templates.length
                          ? 'Позже 24 часов WhatsApp пропускает только одобренный шаблон. Назовите поля шаблона «имя», «номер», «трек», «ссылка» — заполнятся сами.'
                          : 'Одобренных шаблонов пока нет — создайте шаблон категории «О заказе» ниже, в разделе «Шаблоны».'}
                    </span>
                  </label>
                </>
              )}
            </div>
          );
        })}
      </div>

      <div className="row" style={{ gap: 10, marginTop: 14, alignItems: 'center' }}>
        <button type="button" className="btn btn-primary btn-sm" disabled={pending} onClick={save}>{pending ? 'Сохраняю…' : 'Сохранить'}</button>
        {state.kind === 'saved' && <span className="small muted">Сохранено — следующая смена статуса уйдёт с этими текстами.</span>}
        {state.kind === 'error' && <span className="small" style={{ color: 'var(--red)' }}>{state.text}</span>}
      </div>
    </section>
  );
}
