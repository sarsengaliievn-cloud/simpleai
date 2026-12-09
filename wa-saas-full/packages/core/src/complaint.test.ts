import { describe, it, expect } from 'vitest';
import { complaintSignal, parseShopMessage } from './complaint.js';

describe('Сенім: признак жалобы', () => {
  it('явная жалоба', () => {
    for (const t of ['Подошва отклеилась через неделю', 'У вас брак', 'хочу вернуть деньги', 'Ақау бар екен', 'ботинки порвались', 'Каблук отпал', 'качество ужасное', 'Сапаларыныз Оте нашар болып шыкты', '1 жыл бурын етик алгам кыста аяктан суык откизеди Жане аякты жауратады', 'табаны түсіп қалды']) {
      expect(complaintSignal(t), t).toBe('strong');
    }
  });
  it('похоже на жалобу, если уже покупал', () => {
    for (const t of ['Малы оказались, можно обменять?', 'Жмут сильно', 'хочу поменять размер', 'Велики']) {
      expect(complaintSignal(t), t).toBe('medium');
    }
  });
  it('не жалоба', () => {
    for (const t of ['Есть 40 размер?', 'Если не подойдет, можно обменять?', 'Можно ли вернуть если что', 'Сколько стоит доставка', 'Спасибо', 'ок']) {
      expect(complaintSignal(t), t).toBe(null);
    }
  });
  it('сообщение от склада', () => {
    expect(parseShopMessage({ id: 'd1', phone: '87011234567', text: 'Обмен одобрен', complaintId: 'm1' })).toMatchObject({ id: 'd1', complaintId: 'm1' });
    expect(parseShopMessage({ id: 'd2', phone: '87011234567', text: '' })).toMatch(/пустой/);
  });
});
