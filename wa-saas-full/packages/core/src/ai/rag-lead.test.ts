import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';

const kb = JSON.parse(readFileSync(new URL('../__fixtures__/kb-shoqai.json', import.meta.url), 'utf8')) as { promo: string; pay: string };

// Что «поймёт» и что «ответит» модель — задаёт каждый тест.
const fake = {
  understand: {} as Record<string, unknown>,
  reply: { answer: '', confidence: 90, needs_human: false } as { answer: string; confidence: number; needs_human: boolean },
  calls: [] as any[],
  vectorHits: [] as any[],
};

vi.mock('./factory.js', () => ({
  resolveAI: () => ({ provider: 'x', model: 'm' }), billingProvider: () => 'x',
  getAIFor: () => ({
    embed: async (t: string[]) => t.map(() => [0]),
    generate: async (p: any) => {
      fake.calls.push(p);
      if (/разбираешь сообщение/.test(p.system)) return { text: JSON.stringify({ query: '', intent: 'info', lang: 'kk', ...fake.understand }), inputTokens: 1, outputTokens: 1 };
      return { text: JSON.stringify(fake.reply), inputTokens: 1, outputTokens: 1 };
    },
  }),
}));
vi.mock('@wa/db', () => ({
  searchChunks: async () => fake.vectorHits,
  searchChunksByWords: async () => [
    { chunkId: 'promo', documentId: 'd1', documentTitle: 'Акция 38 900 — клиент пишет с рекламы', ordinal: 0, content: kb.promo, score: 0 },
    { chunkId: 'pay', documentId: 'd2', documentTitle: 'Оплата', ordinal: 0, content: kb.pay, score: 0 },
  ],
}));

import { answerQuestion, HUMAN_Q, leadFallback, paymentMethods } from './rag.js';

const config = { role: '', goals: [], tone: 'дружелюбный', languages: ['ru', 'kk'], forbidden: '', extraRules: '', advancedMode: false, advancedPrompt: '', confidenceThreshold: 70 };
const ask = (question: string, lead?: unknown, history: any[] = []) =>
  answerQuestion({ companyId: 'c', company: { name: 'SHOQAI' }, config, question, lead, history, photo: question.startsWith('[Фото') });
const lastPrompt = () => fake.calls.at(-1).messages.at(-1).content as string;

beforeEach(() => {
  fake.understand = {};
  fake.reply = { answer: '', confidence: 90, needs_human: false };
  fake.calls = [];
  fake.vectorHits = [];
});

describe('приветствие начинает заявку', () => {
  it('«Сәлеметсіз бе» — здороваемся, «Қалыңыз қалай?» и что ищет; менеджера не зовём', async () => {
    fake.reply = { answer: 'Сәлеметсіз бе! Қалыңыз қалай? Не іздеп жүрсіз?', confidence: 100, needs_human: false };
    const r = await ask('Сәлеметсіз бе');
    expect(r.needsHuman).toBe(false);
    expect(lastPrompt()).toMatch(/Қалыңыз қалай/);
    expect(lastPrompt()).toMatch(/спроси для заказа: не іздеп жүрсіз\./);
    expect(lastPrompt()).not.toMatch(/чем могу помочь\?/i);
  });
  it('модель промолчала — всё равно здороваемся и спрашиваем', async () => {
    const r = await ask('Саламатсыз ба');
    expect(r.needsHuman).toBe(false);
    expect(r.answer).toBe('Сәлеметсіз бе! Қалыңыз қалай? Не іздеп жүрсіз?');
  });
  it('«Рахмет» — просто благодарность, заявку не начинаем', async () => {
    fake.reply = { answer: 'Оқасы жоқ!', confidence: 100, needs_human: false };
    await ask('Рахмет');
    expect(lastPrompt()).not.toMatch(/Қалыңыз қалай/);
  });
});

describe('очевидный ответ из базы не теряется', () => {
  it('фраза с рекламы: по смыслу 0,5, по словам ~1 — бот отвечает сам', async () => {
    fake.vectorHits = [{ chunkId: 'promo', documentId: 'd1', documentTitle: 'Акция 38 900', ordinal: 0, content: kb.promo, score: 0.5 }];
    fake.understand = { query: 'Хочу купить по акции 38 900', intent: 'buy', kind: 'зимняя обувь' };
    fake.reply = { answer: 'Иә, қазір акция жүріп жатыр: қысқы аяқ киім — 38 900 ₸… Атыңыз кім және қай размер керек?', confidence: 95, needs_human: false };
    const r = await ask('саламатсыз ба! 38 900 тг жеңілдікпен алғым келеді.');
    expect(r.topScore).toBeGreaterThanOrEqual(0.95);
    expect(r.confidence).toBe(95);
    expect(r.needsHuman).toBe(false);
    expect(r.hits[0]!.chunkId).toBe('promo');
    expect(r.answer).toMatch(/акция/);
  });
});

describe('нет ответа в базе — не бросаем клиента', () => {
  it('вопрос без ответа: «уточнит менеджер» + следующий пункт, вопрос — в заявку', async () => {
    fake.understand = { query: 'Есть ли скидка для пенсионеров?', intent: 'info' };
    fake.reply = { answer: 'Бұл сұрақты менеджер нақтылайды.', confidence: 40, needs_human: true };
    const r = await ask('Зейнеткерлерге жеңілдік бар ма?', { name: 'Дана' });
    expect(r.needsHuman).toBe(false);
    expect(r.answer).toBe('Бұл сұрақ бойынша менеджер нақты жауап береді. Ал әзірге айтыңызшы: не іздеп жүрсіз және қандай размер киесіз?');
    expect(r.lead?.questions).toBe('Зейнеткерлерге жеңілдік бар ма?');
    expect(r.lead?.name).toBe('Дана');
    expect(lastPrompt()).toMatch(/не выдумывай/);
  });
  it('без базы модель назвала цену — это выдумка, отвечаем шаблоном', async () => {
    fake.understand = { query: 'Сколько стоят детские?', intent: 'info', lang: 'ru' };
    fake.reply = { answer: 'Детские стоят 19 900 ₸. Как вас зовут?', confidence: 90, needs_human: false };
    const r = await ask('Сколько стоят детские?');
    expect(r.answer).toMatch(/^По этому вопросу точно подскажет менеджер/);
    expect(r.lead?.questions).toBe('Сколько стоят детские?');
  });
  it('клиент просто ответил «Айгерім» — бот благодарит и спрашивает дальше, без менеджера', async () => {
    fake.understand = { query: 'Меня зовут Айгерім', intent: 'other', name: 'Айгерім' };
    fake.reply = { answer: 'Рахмет, Айгерім! Не іздеп жүрсіз және қандай размер киесіз?', confidence: 95, needs_human: false };
    const r = await ask('Айгерім');
    expect(r.needsHuman).toBe(false);
    expect(r.answer).toMatch(/Айгерім/);
    expect(r.lead?.name).toBe('Айгерім');
    expect(r.lead?.questions).toBe('');
  });
  it('заявка собрана, а вопроса в базе нет — тогда менеджеру', async () => {
    const full = { name: 'Дана', want: 'етік', size: '38', city: 'Алматы', delivery: 'самовывоз', address: 'Мега', payment: 'Kaspi' };
    fake.understand = { query: 'Есть ли скидка для пенсионеров?', intent: 'info' };
    fake.reply = { answer: '', confidence: 0, needs_human: true };
    const r = await ask('Зейнеткерлерге жеңілдік бар ма?', full);
    expect(r.needsHuman).toBe(true);
  });
});

describe('фото клиента', () => {
  it('фото + «Бағасы қанша?»: модель видит описание и правило про похожие; что ищет — в заявку', async () => {
    fake.understand = { query: 'черные зимние ботинки цена', intent: 'buy', kind: 'ботинки', season: 'зима', color: 'черный' };
    fake.reply = { answer: 'Ұқсас модельдер бар: … Қандай размер киесіз және қай қаладан боласыз?', confidence: 90, needs_human: false };
    const r = await ask('[Фото клиента: черные зимние ботинки, мех внутри]\nБағасы қанша?', undefined);
    expect(lastPrompt()).toMatch(/как «похожие»/);
    expect(r.needsHuman).toBe(false);
    expect(r.lead?.want).toBe('ботинки, зима, черный');
  });
  it('похожих не нашла — «фото көрдім, менеджер нақтылайды» и размер с городом, без передачи', async () => {
    fake.understand = { query: 'ботинки цена', intent: 'buy', kind: 'ботинки', lang: 'kk' };
    fake.reply = { answer: '', confidence: 20, needs_human: true };
    const r = await answerQuestion({ companyId: 'c', company: { name: 'SHOQAI' }, config, question: '[Фото клиента: черные ботинки]\nБағасы қанша?', photo: true });
    expect(r.needsHuman).toBe(false);
    expect(r.answer).toBe('Фотоны көрдім! Бұл модельді және бағасын менеджер нақтылап береді. Ал әзірге айтыңызшы: қандай размер киесіз және қай қаладан боласыз?');
    expect(r.lead?.questions).toMatch(/Бағасы қанша/);
  });
});

describe('просит человека — сразу менеджеру', () => {
  it('узнаёт просьбу', () => {
    for (const q of ['Менеджермен сөйлессем', 'позовите оператора', 'перезвоните мне', 'маманмен байланыстырыңыз', 'Қоңырау шалыңызшы'])
      expect(HUMAN_Q.test(q), q).toBe(true);
    for (const q of ['41 размер бар ма', 'сколько стоит', 'Сәлеметсіз бе'])
      expect(HUMAN_Q.test(q), q).toBe(false);
  });
  it('уходит менеджеру с тем, что уже известно', async () => {
    fake.understand = { query: 'Хочу поговорить с менеджером', intent: 'other', size: '40' };
    const r = await ask('Менеджермен сөйлессем, размер 40', { name: 'Ерлан' });
    expect(r.needsHuman).toBe(true);
    expect(r.humanRequest).toBe(true);
    expect(r.lead).toMatchObject({ name: 'Ерлан', size: '40' });
  });
});

describe('язык приветствия', () => {
  it('казахский русскими буквами — казахский', async () => {
    const { guessLang } = await import('./rag.js');
    expect(guessLang('Саламатсыз ба')).toBe('kk');
    expect(guessLang('салем калайсыз')).toBe('kk');
    expect(guessLang('Здравствуйте')).toBe('ru');
    expect(guessLang('Добрый вечер')).toBe('ru');
  });
});

describe('оплата из базы знаний', () => {
  it('берём строки об оплате из фрагмента базы', async () => {
    const p = await paymentMethods('c');
    expect(p).toMatch(/Kaspi/);
    expect(p).toMatch(/рассрочк/i);
    expect(p).not.toMatch(/38 900/);
  });
  it('спрашиваем оплату — в подсказке модели только способы из базы', async () => {
    fake.understand = { query: 'Меня зовут Дана, адрес Абая 1', intent: 'other', name: 'Дана', address: 'Абая 1' };
    fake.reply = { answer: 'Рахмет! Қалай төлейсіз?', confidence: 95, needs_human: false };
    await ask('Дана, Абая 1', { want: 'етік', size: '38', city: 'Алматы', delivery: 'курьер' });
    expect(lastPrompt()).toMatch(/Способы оплаты называй только эти, из базы знаний: «[^»]*Kaspi/);
  });
});

describe('шаблон ответа', () => {
  it('по-русски, без «неизвестного» вопроса', () => {
    expect(leadFallback('ru', ['size', 'city'], false)).toBe('Хорошо! А пока подскажите, пожалуйста: какой размер и из какого вы города?');
  });
});
