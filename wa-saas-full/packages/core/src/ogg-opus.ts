/**
 * Голосовое из браузера → голосовое WhatsApp.
 *
 * Chrome и Edge записывают микрофон только в WebM, а WhatsApp показывает
 * «голосовое» (с микрофоном и расшифровкой) только для Ogg/Opus. Звук в
 * обоих — один и тот же Opus, поэтому не перекодируем, а перекладываем
 * пакеты из одной обёртки в другую: быстро, без ffmpeg и без потери качества.
 */

export class VoiceFormatError extends Error {}

// ── WebM (Matroska / EBML) ───────────────────────────────

/** Контейнеры, внутрь которых заходим; всё остальное пропускаем по размеру. */
const MASTER = new Set([
  0x18538067, // Segment
  0x1f43b675, // Cluster
  0xa0, // BlockGroup
  0x1654ae6b, // Tracks
  0xae, // TrackEntry
  0xe1, // Audio
]);
const CODEC_ID = 0x86;
const CODEC_PRIVATE = 0x63a2;
const CHANNELS = 0x9f;
const SIMPLE_BLOCK = 0xa3;
const BLOCK = 0xa1;

/** Число переменной длины EBML. ID — с маркером длины, размер — без. */
function vint(buf: Uint8Array, pos: number, keepMarker: boolean) {
  const first = buf[pos];
  if (first === undefined || first === 0) throw new VoiceFormatError('Повреждённый WebM');
  let len = 1;
  while (!(first & (0x80 >> (len - 1)))) len++;
  if (pos + len > buf.length) throw new VoiceFormatError('Обрезанный WebM');
  let value = keepMarker ? first : first & (0xff >> len);
  let allOnes = value === (0xff >> len);
  for (let i = 1; i < len; i++) {
    const b = buf[pos + i]!;
    value = value * 256 + b;
    if (b !== 0xff) allOnes = false;
  }
  return { value, len, unknown: !keepMarker && allOnes };
}

export type OpusStream = { channels: number; preSkip: number; rate: number; packets: Uint8Array[] };

/** Пакеты Opus из WebM, как его пишет MediaRecorder (размеры секций часто «неизвестны»). */
export function readWebmOpus(buf: Uint8Array): OpusStream {
  if (buf[0] !== 0x1a || buf[1] !== 0x45 || buf[2] !== 0xdf || buf[3] !== 0xa3) throw new VoiceFormatError('Это не WebM');
  let codec = '';
  let head: Uint8Array | null = null;
  let channels = 1;
  const packets: Uint8Array[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const id = vint(buf, pos, true);
    const size = vint(buf, pos + id.len, false);
    const start = pos + id.len + size.len;
    if (MASTER.has(id.value)) { pos = start; continue; }
    if (size.unknown) throw new VoiceFormatError('Повреждённый WebM');
    // Последний кусок записи может оборваться — берём то, что целое.
    const end = start + size.value;
    if (end > buf.length) break;
    if (id.value === CODEC_ID) codec = new TextDecoder().decode(buf.subarray(start, end));
    else if (id.value === CODEC_PRIVATE) head = buf.subarray(start, end);
    else if (id.value === CHANNELS) channels = buf[start] ?? 1;
    else if (id.value === SIMPLE_BLOCK || id.value === BLOCK) {
      const track = vint(buf, start, false);
      const flags = buf[start + track.len + 2]!;
      if (flags & 0x06) throw new VoiceFormatError('WebM с лейсингом не поддерживается');
      const frame = buf.subarray(start + track.len + 3, end);
      if (frame.length) packets.push(frame);
    }
    pos = end;
  }
  if (codec && codec !== 'A_OPUS') throw new VoiceFormatError(`В записи не Opus, а ${codec}`);
  if (!packets.length) throw new VoiceFormatError('Пустая запись');
  // OpusHead из WebM: канал — байт 9, pre-skip — 10–11, частота — 12–15.
  const isHead = head && head.length >= 19 && new TextDecoder().decode(head.subarray(0, 8)) === 'OpusHead';
  const view = isHead ? new DataView(head!.buffer, head!.byteOffset, head!.byteLength) : null;
  return {
    channels: view ? view.getUint8(9) : channels,
    preSkip: view ? view.getUint16(10, true) : 312,
    rate: view ? view.getUint32(12, true) || 48000 : 48000,
    packets,
  };
}

// ── Ogg ─────────────────────────────────────────────────

/** Сколько отсчётов (48 кГц) в пакете Opus — по его первому байту (RFC 6716, 3.1). */
export function opusSamples(packet: Uint8Array) {
  const toc = packet[0] ?? 0;
  const config = toc >> 3;
  const frame48 = config < 12
    ? [480, 960, 1920, 2880][config & 3]!
    : config < 16
      ? [480, 960][config & 1]!
      : [120, 240, 480, 960][config & 3]!;
  const c = toc & 3;
  const frames = c === 0 ? 1 : c === 3 ? (packet[1] ?? 0) & 0x3f : 2;
  return frame48 * frames;
}

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    t[i] = r >>> 0;
  }
  return t;
})();

function crc32(data: Uint8Array) {
  let crc = 0;
  for (const b of data) crc = ((crc << 8) ^ CRC[((crc >>> 24) ^ b) & 0xff]!) >>> 0;
  return crc;
}

function page(packets: Uint8Array[], granule: bigint, serial: number, seq: number, flags: number) {
  const lacing: number[] = [];
  for (const p of packets) {
    for (let n = p.length; ; n -= 255) {
      lacing.push(Math.min(n, 255));
      if (n < 255) break;
    }
  }
  const bodyLen = packets.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(27 + lacing.length + bodyLen);
  const v = new DataView(out.buffer);
  out.set([0x4f, 0x67, 0x67, 0x53], 0); // OggS
  v.setUint8(4, 0);
  v.setUint8(5, flags);
  v.setBigInt64(6, granule, true);
  v.setUint32(14, serial, true);
  v.setUint32(18, seq, true);
  v.setUint8(26, lacing.length);
  out.set(lacing, 27);
  let at = 27 + lacing.length;
  for (const p of packets) { out.set(p, at); at += p.length; }
  v.setUint32(22, crc32(out), true);
  return out;
}

/** Ogg/Opus-файл из пакетов: заголовок, теги и звук страницами примерно по секунде. */
export function writeOggOpus(stream: OpusStream, serial = Math.floor(Math.random() * 0xffffffff)) {
  const head = new Uint8Array(19);
  const hv = new DataView(head.buffer);
  head.set(new TextEncoder().encode('OpusHead'), 0);
  hv.setUint8(8, 1);
  hv.setUint8(9, stream.channels);
  hv.setUint16(10, stream.preSkip, true);
  hv.setUint32(12, stream.rate, true);
  hv.setInt16(16, 0, true);
  hv.setUint8(18, 0);

  const vendor = new TextEncoder().encode('SaudaBot');
  const tags = new Uint8Array(8 + 4 + vendor.length + 4);
  const tv = new DataView(tags.buffer);
  tags.set(new TextEncoder().encode('OpusTags'), 0);
  tv.setUint32(8, vendor.length, true);
  tags.set(vendor, 12);
  tv.setUint32(12 + vendor.length, 0, true);

  const pages: Uint8Array[] = [page([head], 0n, serial, 0, 0x02), page([tags], 0n, serial, 1, 0)];
  let seq = 2;
  let granule = 0n;
  let batch: Uint8Array[] = [];
  let segments = 0;
  const flush = (last: boolean) => {
    pages.push(page(batch, granule, serial, seq++, last ? 0x04 : 0));
    batch = [];
    segments = 0;
  };
  stream.packets.forEach((p, i) => {
    const need = Math.floor(p.length / 255) + 1;
    if (segments + need > 255 || batch.length >= 50) flush(false);
    batch.push(p);
    segments += need;
    granule += BigInt(opusSamples(p));
    if (i === stream.packets.length - 1) flush(true);
  });

  const total = pages.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of pages) { out.set(p, at); at += p.length; }
  return out;
}

/** WebM-запись браузера → Ogg/Opus для голосового WhatsApp. */
export function webmToOggOpus(webm: Uint8Array) {
  return writeOggOpus(readWebmOpus(webm));
}

/** Длительность записи в секундах — для подписи и проверки «не пустое ли». */
export function opusSeconds(stream: OpusStream) {
  return stream.packets.reduce((s, p) => s + opusSamples(p), 0) / 48000;
}
