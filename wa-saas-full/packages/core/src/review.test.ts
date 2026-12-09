import { describe, it, expect } from 'vitest';
import { classifyReviewReply, parseReviewRequest } from './review.js';

describe('ответ на просьбу об отзыве', () => {
  it('доволен', () => {
    for (const t of ['Спасибо, всё отлично!', 'Рахмет, бәрі жақсы', 'Очень понравились ботинки 👍', 'Керемет', 'Всё отлично', 'норм, спасибо', 'Не плохо, спасибо']) {
      expect(classifyReviewReply(t), t).toBe('good');
    }
  });
  it('жалоба', () => {
    for (const t of ['Проблема', 'Мәселе бар', 'подошва отклеилась через день', 'Хочу вернуть, жмут', 'не понравилось', 'ақау бар екен', 'ұнамады', 'брак', 'не очень если честно', 'Размер не подошёл, можно обмен?']) {
      expect(classifyReviewReply(t), t).toBe('bad');
    }
  });
  it('другое — отвечает ассистент', () => {
    for (const t of ['А есть 40 размер?', 'Кто это?', '', 'Когда будут новые модели']) {
      expect(classifyReviewReply(t), t).toBe('other');
    }
  });
  it('разбор того, что прислал склад', () => {
    const r = parseReviewRequest({ id: 's1', phone: '8 701 123 45 67', name: 'Айгерим', values: { Имя: 'Айгерим', магазин: 'Розыбакиева' }, link: 'https://2gis.kz/almaty/firm/1' });
    expect(r).toMatchObject({ id: 's1', values: { имя: 'Айгерим', магазин: 'Розыбакиева', ссылка: 'https://2gis.kz/almaty/firm/1' } });
    expect(parseReviewRequest({ id: 's2', phone: '12' })).toMatch(/нет телефона/);
    expect(parseReviewRequest({ id: 's3', phone: '87011234567', link: 'http://x' })).toMatch(/https/);
  });
});
