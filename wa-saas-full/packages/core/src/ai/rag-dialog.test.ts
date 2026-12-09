/**
 * Переписка, на которую жаловался владелец (8 декабря): бот на приветствие и
 * на ответы «Астана», «37 размер» писал «менеджер нақты жауап береді» и трижды
 * спрашивал размер. Здесь — как должно быть.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const fake = {
  understand: {} as Record<string, unknown>,
  reply: { answer: '', confidence: 90, needs_human: false } as { answer: string; confidence: number; needs_human: boolean },
  calls: [] as any[],
  hits: [] as any[],
};
vi.mock('./factory.js', () => ({
  resolveAI: () => ({ provider: 'x', model: 'm' }), billingProvider: () => 'x',
  getAIFor: () => ({
    embed: async (t: string[]) => t.map(() => [0]),
    generate: async (p: any) => {
      fake.calls.push(p);
      if (/разбираешь сообщение/.test(p.system)) return { text: JSON.stringify({ query: '', intent: 'other', lang: 'kk', ...fake.understand }), inputTokens: 1, outputTokens: 1 };
      return { text: JSON.stringify(fake.reply), inputTokens: 1, outputTokens: 1 };
    },
  }),
}));
vi.mock('@wa/db', () => ({ searchChunks: async () => fake.hits, searchChunksByWords: async () => [] }));

import { answerQuestion, isSmallTalk } from './rag.js';
import { isQuestion, recentlyAsked, leadFromText } from '../lead.js';
import { normalizeCatalog, searchCatalog } from '../catalog.js';

const config = { role: '', goals: [], tone: 'дружелюбный', languages: ['ru', 'kk'], forbidden: '', extraRules: '', advancedMode: false, advancedPrompt: '', confidenceThreshold: 70 };
const ask = (question: string, lead: unknown, history: any[] = []) =>
  answerQuestion({ companyId: 'c', company: { name: 'SHOQAI' }, config, question, lead, history });
const lastPrompt = () => fake.calls.at(-1).messages.at(-1).content as string;

beforeEach(() => {
  fake.understand = {};
  fake.reply = { answer: '', confidence: 90, needs_human: false };
  fake.calls = [];
  fake.hits = [];
});

describe('приветствие', () => {
  it('«Ассалаумағаликум» и другие написания — приветствие', () => {
    for (const g of ['Ассалаумағаликум', 'Ассаламуалейкум', 'Ассалаумагалейкум', 'Салам алейкум', 'Сәлеметсізбе', 'Саламатсызба', 'Уағалейкум ассалам'])
      expect(isSmallTalk(g), g).toBe(true);
    expect(isSmallTalk('Ассалаумағаликум, етік бар ма?')).toBe(false);
  });
  it('на приветствие — приветствие и один вопрос, без «менеджер»', async () => {
    const r = await ask('Ассалаумағаликум', null);
    expect(r.needsHuman).toBe(false);
    expect(r.answer).toBe('Сәлеметсіз бе! Қалыңыз қалай? Не іздеп жүрсіз?');
    expect(r.answer).not.toMatch(/менеджер/);
  });
});

describe('вопрос это или ответ', () => {
  it('узнаёт вопросы клиента', () => {
    for (const q of ['дүкендеріңзде женский қыстық аяқ киімдер барма ?', 'Бағасы қанша', 'Доставка бар ма', 'Есть 37 размер?', 'Сколько стоит'])
      expect(isQuestion(q), q).toBe(true);
    for (const q of ['Астана', '37 размер', '???', 'Айгерім', 'жақсы рахмет'])
      expect(isQuestion(q), q).toBe(false);
  });
  it('размер и город — прямо из текста', () => {
    expect(leadFromText('Астана\n37 размер')).toEqual({ size: '37', city: 'Астана' });
    expect(leadFromText('38')).toEqual({ size: '38' });
    expect(leadFromText('Өскеменнен жазып отырмын')).toEqual({ city: 'Усть-Каменогорск' });
    expect(leadFromText('оралу керек')).toEqual({});
    expect(leadFromText('2 пара керек')).toEqual({});
  });
});

describe('ответы клиента на вопросы бота', () => {
  it('«Астана» + «37 размер»: заявка запомнила, бот не пишет «менеджер» и не спрашивает размер снова', async () => {
    // Разбор моделью упустил размер — текст всё равно поймал.
    fake.understand = { city: 'Астана' };
    fake.hits = [{ chunkId: 'k', documentId: 'd', documentTitle: 'Доставка', ordinal: 0, content: 'Доставка по Казахстану 4–8 дней', score: 0.4 }];
    fake.reply = { answer: '', confidence: 30, needs_human: true };
    const history = [
      { role: 'user', content: 'дүкендеріңзде женский қыстық аяқ киімдер барма ?' },
      { role: 'assistant', content: 'Иә, бар! … Қандай размер киесіз және қай қаладан боласыз?' },
    ];
    const r = await ask('Астана\n37 размер', { want: 'женская зимняя обувь' }, history);
    expect(r.needsHuman).toBe(false);
    expect(r.lead).toMatchObject({ size: '37', city: 'Астана' });
    expect(r.answer).not.toMatch(/менеджер/);
    expect(r.answer).not.toMatch(/размер/);
    expect(r.answer).toBe('Рахмет! Атыңыз кім және жеткізу ме, әлде дүкеннен аласыз ба?');
    expect(r.lead?.questions).toBe('');
  });
  it('«???» — без «менеджер ответит», вопросы, которые бот только что задал, не повторяем', async () => {
    fake.reply = { answer: '', confidence: 20, needs_human: true };
    const history = [{ role: 'assistant', content: 'Атыңыз кім және жеткізу ме, әлде дүкеннен аласыз ба?' }];
    const r = await ask('???', { want: 'етік', size: '37', city: 'Астана' }, history);
    expect(r.answer).not.toMatch(/менеджер/);
    expect(r.answer).not.toMatch(/атыңыз|жеткізу/i);
    expect(r.needsHuman).toBe(false);
  });
  it('клиент спросил сам — в подсказке модели один вопрос для заказа и «главное — ответить»', async () => {
    fake.reply = { answer: 'Иә, бар…', confidence: 90, needs_human: false };
    await ask('Доставка бар ма?', { want: 'етік' });
    expect(lastPrompt()).toMatch(/ГЛАВНОЕ — ответить на то, что клиент спросил/);
    expect(lastPrompt()).toMatch(/В конце можно спросить для заказа: размер\./);
  });
  it('что бот спрашивал в последних сообщениях', () => {
    expect(recentlyAsked(['Қандай размер киесіз және қай қаладан боласыз?'])).toEqual(['size', 'city']);
  });
});

describe('склад: «женский қыстық аяқ киімдер барма?»', () => {
  const catalog = normalizeCatalog({
    stores: [{ id: 's', name: 'Астана', city: 'Астана' }],
    items: [
      { id: 'w1', name: 'Сапоги Снежана', category: 'Сапоги', gender: 'w', season: 'Зима', color: 'Белый', price: 38900, sizes: [{ size: '37', inStock: true }] },
      { id: 'w2', name: 'Ботинки Айла', category: 'Ботинки', gender: 'w', season: 'Зима', color: 'Чёрный', price: 38900, sizes: [{ size: '38', inStock: true }] },
      { id: 'm1', name: 'Ботинки Арктика', category: 'Ботинки', gender: 'm', season: 'Зима', color: 'Чёрный', price: 38900, sizes: [{ size: '42', inStock: true }] },
      { id: 's1', name: 'Кеды Лето', category: 'Кеды', gender: 'w', season: 'Лето', color: 'Белый', price: 19900, sizes: [{ size: '37', inStock: true }] },
    ],
  });
  it('«аяқ киім» — это любая обувь: показываем женскую зимнюю', () => {
    const m = searchCatalog(catalog, { kind: 'аяқ киім', gender: 'w', season: 'қыстық', pick: true, random: () => 0.5 });
    expect(m.mode).toBe('pick');
    expect(m.items.map((i) => i.id).sort()).toEqual(['w1', 'w2']);
    expect(m.kindMissing).toBeUndefined();
  });
});
