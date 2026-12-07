import { describe, it, expect } from 'vitest';
import { normalizeCatalog, searchCatalog, colorStems, cityKey, shopCities } from './catalog.js';
import { emptyLead, mergeLead, applyShops, leadMissing, leadNote, type LeadContext } from './lead.js';

const catalog = normalizeCatalog({
  stores: [
    { id: 'a1', name: 'SHOQAI Розыбакиева', city: 'Алматы', address: 'Розыбакиева 247' },
    { id: 'a2', name: 'SHOQAI Абая', city: 'Алматы', address: 'Абая 150' },
    { id: 's1', name: 'SHOQAI Астана', city: 'Астана', address: 'Кенесары 40' },
    { id: 'w', name: 'Склад', city: 'Алматы', warehouse: true },
  ],
  items: [
    { id: 'i1', name: 'Сапоги Снежана', category: 'Сапоги', gender: 'w', season: 'Зима', color: 'Белый', price: 32900, sizes: [{ size: '37', inStock: true }], avail: { a1: [['37', 0]] } },
    { id: 'i2', name: 'Сапоги Милана', category: 'Сапоги', gender: 'w', season: 'Зима', color: 'Бежевый', price: 34900, sizes: [{ size: '38', inStock: true }], avail: { s1: [['38', 0]] } },
    { id: 'i3', name: 'Сапоги Ночь', category: 'Сапоги', gender: 'w', season: 'Зима', color: 'Чёрный', price: 29900, sizes: [{ size: '38', inStock: true }], avail: { a2: [['38', 0]] } },
    { id: 'i4', name: 'Ботинки Арктика', category: 'Ботинки', gender: 'm', season: 'Зима', color: 'Чёрный', price: 38900, sizes: [{ size: '42', inStock: true }], avail: { a1: [['42', 0]] } },
  ],
});
const ctx: LeadContext = { cities: shopCities(catalog), cityKey };

describe('цвет по-казахски', () => {
  it('«Ақ беж түстері» — белый или бежевый', () => {
    expect(colorStems('Ақ беж түстері')).toEqual(['бел', 'беж']);
    expect(colorStems('қара')).toEqual(['черн']);
    expect(colorStems('белый, бежевый')).toEqual(['бел', 'беж']);
  });
  it('«Женский барма етіктер, ақ беж» — находит белые и бежевые женские сапоги', () => {
    const m = searchCatalog(catalog, { kind: 'етік', gender: 'w', color: 'ақ беж', random: () => 0.5, pick: true });
    expect(m.mode).toBe('pick');
    expect(m.items.map((i) => i.id).sort()).toEqual(['i1', 'i2']);
    expect(m.colorMissing).toBeUndefined();
  });
  it('такого цвета нет — показываем другие и помечаем', () => {
    const m = searchCatalog(catalog, { kind: 'сапоги', gender: 'w', color: 'қызыл', random: () => 0.5, pick: true });
    expect(m.items.length).toBe(3);
    expect(m.colorMissing).toBe('қызыл');
  });
});

describe('города и магазины', () => {
  it('ключ города: окончания и старые названия', () => {
    expect(cityKey('Алматыда')).toBe('алмат');
    expect(cityKey('Алмата')).toBe('алмат');
    expect(cityKey('Нур-Султан')).toBe('астан');
    expect(cityKey('Астанадан')).toBe('астан');
    expect(shopCities(catalog).map((c) => `${c.city}:${c.shops.length}`)).toEqual(['Алматы:2', 'Астана:1']);
  });
  it('Өскемен — магазина нет: сразу доставка, самовывоз не предлагаем', () => {
    const lead = applyShops(mergeLead(emptyLead(), { want: 'сапоги', size: '41', city: 'Өскемен', name: 'Мөлдір' }), ctx);
    expect(lead.delivery).toMatch(/^доставка/);
    expect(leadMissing(lead)).toEqual(['address', 'payment']);
    const note = leadNote(lead, { ...ctx, payments: 'Kaspi, Halyk, Kaspi Red, рассрочка на 12 месяцев' });
    expect(note).toMatch(/В городе клиента \(Өскемен\) магазина нет/);
    expect(note).toMatch(/адрес доставки и как удобнее оплатить/);
    expect(note).toMatch(/только эти, из базы знаний: «Kaspi, Halyk, Kaspi Red, рассрочка на 12 месяцев»/);
    expect(note).toMatch(/наличные и т\.п\.\) не предлагай/);
  });
  it('Астана, «өзім барамын» — магазин один, «какой магазин» не спрашиваем', () => {
    const lead = applyShops(mergeLead(emptyLead(), { want: 'сапоги', size: '38', city: 'Астана', name: 'Дана', delivery: 'өзім барамын' }), ctx);
    expect(lead.address).toBe('Кенесары 40');
    expect(leadMissing(lead)).toEqual(['payment']);
  });
  it('Алматы, придёт сам — называем оба магазина', () => {
    const lead = applyShops(mergeLead(emptyLead(), { want: 'сапоги', size: '38', city: 'Алматы', name: 'Дана', delivery: 'заберу в магазине' }), ctx);
    expect(leadNote(lead, ctx)).toMatch(/в какой магазин придёт: Розыбакиева 247 или Абая 150/);
  });
  it('Алматы, способ получения не сказан — вопрос с адресами магазинов', () => {
    const lead = applyShops(mergeLead(emptyLead(), { want: 'сапоги', size: '38', city: 'Алматы', name: 'Дана' }), ctx);
    expect(leadNote(lead, ctx)).toMatch(/доставка или заберёт сам в магазине \(Алматы: Розыбакиева 247; Абая 150\)/);
  });
  it('оплаты нет в базе — вариантов не называем', () => {
    const lead = mergeLead(emptyLead(), { want: 'a', size: '1', city: 'Алматы', name: 'b', delivery: 'курьер', address: 'Абая 1' });
    expect(leadNote(lead, ctx)).toMatch(/не перечисляй варианты/);
  });
});
