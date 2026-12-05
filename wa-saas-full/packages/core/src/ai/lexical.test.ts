import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { contentWords, lexicalScore, blendScore, normalizeText } from './lexical.js';

const kb = JSON.parse(readFileSync(new URL('../__fixtures__/kb-shoqai.json', import.meta.url), 'utf8')) as { promo: string; pay: string };

describe('поиск по словам', () => {
  it('«38 900» и «38900» — одно и то же, приветствия не считаются', () => {
    expect(normalizeText('Цена 38 900 ₸!')).toBe('цена 38900');
    expect(contentWords('Саламатсыз ба! 38 900 тг жеңілдікпен алғым келеді.')).toEqual(['38900', 'тг', 'жеңілдікпен']);
  });

  it('фраза клиента с рекламы находит фрагмент «Акция 38 900» почти на 100%', () => {
    const w = contentWords('саламатсыз ба! 38 900 тг жеңілдікпен алғым келеді.');
    expect(lexicalScore(w, kb.promo)).toBeGreaterThanOrEqual(0.95);
    // По смыслу было 0,5 — итог берёт лучшее.
    expect(blendScore(0.5, [w], kb.promo)).toBeGreaterThanOrEqual(0.95);
  });

  it('другие окончания тоже находятся: «жеңілдікті», «акциямен»', () => {
    expect(lexicalScore(contentWords('38900 жеңілдікті акциямен'), kb.promo)).toBeGreaterThan(0.9);
  });

  it('чужой фрагмент не поднимается: акция ≠ оплата', () => {
    const w = contentWords('38 900 тг жеңілдікпен алғым келеді');
    expect(lexicalScore(w, kb.pay)).toBeLessThan(0.35);
  });

  it('одно общее слово — слабый сигнал', () => {
    expect(lexicalScore(contentWords('Етік алғым келеді'), kb.promo)).toBeLessThanOrEqual(0.6);
  });
});
