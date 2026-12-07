import { describe, it, expect, vi, afterEach } from 'vitest';
import { GeminiProvider } from './gemini.js';
import { PHOTO_PROMPT } from './provider.js';

afterEach(() => vi.unstubAllGlobals());

describe('Gemini смотрит на фото', () => {
  it('картинка inline, без подсказки «мыслей», расход токенов', async () => {
    const calls: any[] = [];
    vi.stubGlobal('fetch', async (url: string, init: any) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'думаю…', thought: true }, { text: 'Женские зимние ботинки, чёрные, кожа, мех внутри.' }] } }],
        usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 20, thoughtsTokenCount: 10 },
      }), { status: 200 });
    });
    const g = new GeminiProvider('key', 'gemini-3.6-flash');
    const r = await g.describeImage(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg');
    expect(r).toEqual({ text: 'Женские зимние ботинки, чёрные, кожа, мех внутри.', inputTokens: 300, outputTokens: 30 });
    const part = calls[0].body.contents[0].parts;
    expect(part[0].inline_data).toEqual({ mime_type: 'image/jpeg', data: '/9j/' });
    expect(part[1].text).toBe(PHOTO_PROMPT);
    expect(calls[0].url).toMatch(/gemini-3\.6-flash:generateContent$/);
  });
  it('ошибка Gemini — исключение (фото тогда уйдёт менеджеру)', async () => {
    vi.stubGlobal('fetch', async () => new Response('quota', { status: 429 }));
    await expect(new GeminiProvider('key', 'm').describeImage(Buffer.from([1]), 'image/jpeg')).rejects.toThrow(/429/);
  });
});
