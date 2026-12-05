import { describe, it, expect } from 'vitest';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { readWebmOpus, webmToOggOpus, opusSamples, opusSeconds, VoiceFormatError } from './ogg-opus.js';

const webm = new Uint8Array(readFileSync(new URL('./__fixtures__/voice-chrome.webm', import.meta.url)));

const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

describe('голосовое из браузера', () => {
  it('читает запись Chrome: моно, 48 кГц, около 2 секунд', () => {
    const s = readWebmOpus(webm);
    expect(s.channels).toBe(1);
    expect(s.rate).toBe(48000);
    expect(opusSeconds(s)).toBeGreaterThan(1.8);
    expect(opusSeconds(s)).toBeLessThan(2.6);
  });

  it('Ogg: страницы OggS, первая — OpusHead, вторая — OpusTags', () => {
    const ogg = webmToOggOpus(webm);
    const text = Buffer.from(ogg).toString('latin1');
    expect(text.startsWith('OggS')).toBe(true);
    expect(text.indexOf('OpusHead')).toBe(28);
    expect(text.indexOf('OpusTags')).toBeGreaterThan(40);
    // Последняя страница помечена концом потока.
    const lastPage = text.lastIndexOf('OggS');
    expect(ogg[lastPage + 5]! & 0x04).toBe(4);
  });

  it.skipIf(!hasFfmpeg)('ffmpeg разбирает файл без ошибок, длительность та же', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-'));
    const file = join(dir, 'v.ogg');
    writeFileSync(file, webmToOggOpus(webm));
    const err = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    expect(err).toBe('');
    const info = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { encoding: 'utf8' }));
    expect(info.format.format_name).toBe('ogg');
    expect(info.streams[0].codec_name).toBe('opus');
    expect(info.streams[0].channels).toBe(1);
    expect(Number(info.format.duration)).toBeGreaterThan(1.8);
  });

  it('длина пакета Opus по первому байту', () => {
    expect(opusSamples(new Uint8Array([0xfc]))).toBe(960); // CELT 20 мс
    expect(opusSamples(new Uint8Array([0x0b << 3 | 1]))).toBe(2880 * 2);
    expect(opusSamples(new Uint8Array([0x03, 0x03]))).toBe(1440); // SILK 10 мс × 3 кадра
  });

  it('не WebM — понятная ошибка', () => {
    expect(() => readWebmOpus(new Uint8Array([1, 2, 3, 4]))).toThrow(VoiceFormatError);
  });
});
