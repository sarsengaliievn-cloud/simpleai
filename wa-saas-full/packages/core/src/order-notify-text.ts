/**
 * Тексты сообщений клиенту о статусе заказа: настройки по умолчанию и
 * подстановки. Без серверных импортов — тем же кодом панель показывает
 * предпросмотр, а сервер собирает сообщение.
 */

export const NOTIFY_STATUSES = ['paid', 'assembled', 'shipped'] as const;
export type NotifyStatus = (typeof NOTIFY_STATUSES)[number];

export const NOTIFY_STATUS_LABEL: Record<NotifyStatus, string> = { paid: 'Оплачен', assembled: 'Собран', shipped: 'Отправлен' };

export type StatusMessage = { enabled: boolean; ru: string; kk: string; templateId: string | null };
export type OrderNotifySettings = Record<NotifyStatus, StatusMessage>;

/** Что можно вставить в текст. Строка, где подстановка пустая («Трек-номер: {трек}»), не уходит. */
export const ORDER_PLACEHOLDERS = ['имя', 'номер', 'товары', 'сумма', 'город', 'доставка', 'трек', 'ссылка'] as const;
export type OrderPlaceholder = (typeof ORDER_PLACEHOLDERS)[number];

export const DEFAULT_ORDER_NOTIFY: OrderNotifySettings = {
  paid: {
    enabled: true,
    templateId: null,
    ru: '{имя}, оплату получили, спасибо! 🙏\nЗаказ {номер} собираем: {товары}.\nКак отправим — пришлём трек-номер.',
    kk: '{имя}, төлем түсті, рахмет! 🙏\n{номер} тапсырысыңызды жинап жатырмыз: {товары}.\nЖібергенде трек-нөмірін жазамыз.',
  },
  assembled: {
    enabled: true,
    templateId: null,
    ru: '{имя}, заказ {номер} собран и готов к отправке 📦\nСкоро передадим в доставку.',
    kk: '{имя}, {номер} тапсырысыңыз жиналды, жіберуге дайын 📦\nЖақын арада жеткізуге береміз.',
  },
  shipped: {
    enabled: true,
    templateId: null,
    ru: '{имя}, заказ {номер} отправлен 🚚\nДоставка: {доставка}\nТрек-номер: {трек}\nОтследить: {ссылка}\nСпасибо, что выбрали нас!',
    kk: '{имя}, {номер} тапсырысыңыз жіберілді 🚚\nЖеткізу: {доставка}\nТрек-нөмірі: {трек}\nБақылау: {ссылка}\nБізді таңдағаныңызға рахмет!',
  },
};

const text = (v: unknown, fallback: string) => (typeof v === 'string' ? v.slice(0, 1000) : fallback);

/** Из JSON компании — с текстами по умолчанию для того, что владелец не менял. */
export function normalizeOrderNotify(raw: unknown): OrderNotifySettings {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const out = {} as OrderNotifySettings;
  for (const st of NOTIFY_STATUSES) {
    const d = DEFAULT_ORDER_NOTIFY[st];
    const v = r[st] && typeof r[st] === 'object' ? (r[st] as Record<string, unknown>) : {};
    out[st] = {
      enabled: typeof v.enabled === 'boolean' ? v.enabled : d.enabled,
      ru: text(v.ru, d.ru),
      kk: text(v.kk, d.kk),
      templateId: typeof v.templateId === 'string' && v.templateId ? v.templateId : null,
    };
  }
  return out;
}

/**
 * Текст с подстановками. Пустое значение: строка «Подпись: {x}» не уходит
 * совсем, «{имя}, …» в начале — без имени и с заглавной буквы, остальное —
 * просто без подстановки.
 */
export function renderOrderMessage(template: string, values: Record<OrderPlaceholder, string>) {
  const value = (key: string) => {
    const k = key.trim().toLowerCase();
    return (ORDER_PLACEHOLDERS as readonly string[]).includes(k) ? values[k as OrderPlaceholder] : null;
  };
  const lines: string[] = [];
  for (const line of template.split('\n')) {
    const keys = [...line.matchAll(/\{([^{}]+)\}/g)].map((m) => m[1]!);
    const empty = keys.filter((k) => value(k) === '');
    if (empty.length) {
      // «Трек-номер: {трек}» — строка только ради подстановки: без значения не нужна.
      if (/^\s*[^:{}]{1,40}:\s*\{[^{}]+\}\s*$/.test(line)) continue;
    }
    let out = line;
    if (empty.length) {
      out = out
        .replace(/^\s*\{\s*имя\s*\}\s*[,!]?\s*/i, (m) => (value('имя') === '' ? '' : m))
        .replace(/\s*\{([^{}]+)\}/g, (m, k: string) => (value(k) === '' ? '' : m))
        .replace(/\s+([,.!?:;])/g, '$1')
        .replace(/ {2,}/g, ' ')
        .trim();
      if (!out || /^[,.:;!?\s]*$/.test(out)) continue;
      out = out[0]!.toUpperCase() + out.slice(1);
    }
    out = out.replace(/\{([^{}]+)\}/g, (m, k: string) => value(k) ?? m);
    lines.push(out);
  }
  return lines.join('\n').trim();
}

