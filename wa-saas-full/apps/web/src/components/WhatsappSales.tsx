import Link from 'next/link';
import type { WaSalesReport } from '@wa/core';
import { money } from '@/lib/format';

const share = (part: number, all: number) => (all ? `${Math.round((part / all) * 100)}%` : '—');
const days = (d: number | null) => (d === null ? '—' : d < 1 ? 'в тот же день' : `${String(d).replace('.', ',')} дн.`);

/**
 * «Написали в WhatsApp → купили»: интернет-заказы и покупки в магазине
 * (по телефону на кассе) от клиентов, которые писали за 30 дней до покупки.
 */
export function WhatsappSales({ r, leads, tz }: { r: WaSalesReport; leads: number; tz: string }) {
  const when = new Intl.DateTimeFormat('ru-RU', { timeZone: tz, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  return (
    <section className="card card-p" style={{ marginBottom: 18 }}>
      <h2 className="card-t">Из WhatsApp — в покупку</h2>
      <p className="tiny muted" style={{ marginBottom: 14, maxWidth: '80ch' }}>
        Клиент написал в WhatsApp и в течение 30 дней купил: через интернет-заказ или сам пришёл в магазин.
        Покупка в магазине находится по телефону, который продавец вписал на кассе.
      </p>

      <div className="kpis wa-kpis">
        <div className="kpi kpi-accent">
          <div className="kpi-l">Купили</div>
          <div className="kpi-v">{r.buyers}</div>
          <div className="kpi-d muted">{money(r.revenue)}{leads ? ` · ≈${share(r.buyers, leads)} от обращений` : ''}</div>
        </div>
        <div className="kpi">
          <div className="kpi-l">Интернет-заказ</div>
          <div className="kpi-v">{r.online.count}</div>
          <div className="kpi-d muted">{money(r.online.revenue)} · {share(r.online.count, r.onlineAll.count)} всех заказов</div>
        </div>
        <div className="kpi">
          <div className="kpi-l">Пришли в магазин</div>
          <div className="kpi-v">{r.offline.count}</div>
          <div className="kpi-d muted">{money(r.offline.revenue)} · {share(r.offline.count, r.offlineAll.count)} чеков с телефоном</div>
        </div>
        <div className="kpi">
          <div className="kpi-l">До покупки</div>
          <div className="kpi-v">{days(r.avgDays)}</div>
          <div className="kpi-d muted">от первого сообщения, в среднем</div>
        </div>
      </div>

      {r.rows.length === 0 ? (
        <p className="small muted">
          За период покупок от клиентов из WhatsApp нет. Продажи магазинов начнут приходить после обновления склада;
          проверьте, что продавцы вписывают телефон покупателя на кассе.
        </p>
      ) : (
        <div className="wa-grid">
          {r.byStore.length > 0 && (
            <div>
              <div className="label" style={{ marginBottom: 6 }}>По магазинам</div>
              <table>
                <thead><tr><th>Магазин</th><th className="num">Покупок</th><th className="num">Сумма</th></tr></thead>
                <tbody>
                  {r.byStore.map((s) => (
                    <tr key={s.store}><td>{s.store}</td><td className="num">{s.count}</td><td className="num">{money(s.revenue)}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div style={{ overflowX: 'auto' }}>
            <div className="label" style={{ marginBottom: 6 }}>Последние покупки</div>
            <table>
              <thead><tr><th>Когда</th><th>Клиент</th><th>Где</th><th className="num">Сумма</th><th className="num">После переписки</th></tr></thead>
              <tbody>
                {r.rows.slice(0, 30).map((p) => (
                  <tr key={`${p.kind}-${p.id}`}>
                    <td className="nowrap">{when.format(p.at)}</td>
                    <td><Link href={`/conversations?id=${p.conversationId}`}>{p.customerName}</Link></td>
                    <td>
                      <span className={`chip ${p.kind === 'offline' ? 'chip-ok' : ''}`}>{p.kind === 'offline' ? 'Магазин' : 'Интернет'}</span>{' '}
                      <span className="tiny muted wa-where-d">{[p.label, p.store].filter(Boolean).join(' · ')}</span>
                    </td>
                    <td className="num">{money(p.total)}</td>
                    <td className="num">{days(p.days)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}
