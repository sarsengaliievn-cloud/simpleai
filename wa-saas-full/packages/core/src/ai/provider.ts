export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface GenerateOptions {
  system: string;
  messages: ChatMessage[];
  maxTokens?: number;
  temperature?: number;
}

export interface GenerateResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
}

export interface AIProvider {
  readonly name: string;
  generate(options: GenerateOptions): Promise<GenerateResult>;
  embed(texts: string[]): Promise<number[][]>;
  /** Голосовое → текст. Аудио приходит из WhatsApp как есть (обычно audio/ogg; codecs=opus). */
  transcribe(audio: Buffer, mimeType: string): Promise<string>;
  /** Фото клиента → короткое описание товара для поиска по складу. */
  describeImage(image: Buffer, mimeType: string): Promise<GenerateResult>;
}

/**
 * Что бот «видит» на фото клиента. Описание идёт в обычный разбор сообщения:
 * по нему ищутся похожие модели на складе.
 */
export const PHOTO_PROMPT =
  'Клиент магазина прислал фото (часто скриншот из Instagram или с сайта). Опиши товар на фото одной-двумя ' +
  'строками по-русски, для поиска по складу: что это (ботинки, сапоги, угги, кроссовки, туфли, сумка, одежда…), ' +
  'для кого (женские, мужские, детские — если понятно), сезон (зима, лето, демисезон), цвет, материал (кожа, замша, ' +
  'текстиль, мех), заметные детали (высокое голенище, мех внутри, шнурки, молния, платформа). Если на фото есть ' +
  'текст — артикул, название, цена, размер, — перепиши его как есть. Без вступлений и догадок о магазине. ' +
  'Если товара на фото нет — верни пустую строку.';

/** Фото WhatsApp — до 5 МБ; больше не отправляем модели. */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/** Общая инструкция для расшифровки: в Казахстане голосовые часто на смеси языков. */
export const TRANSCRIBE_PROMPT =
  'Расшифруй голосовое сообщение клиента дословно, на том языке, на котором он говорит ' +
  '(русский, казахский или их смесь). Не переводи, не отвечай на вопрос и не добавляй ' +
  'пояснений — верни только текст сказанного. Если речи не слышно, верни пустую строку.';

/** Голосовые WhatsApp не больше 16 МБ; inline-лимит Gemini — 20 МБ на весь запрос. */
export const MAX_AUDIO_BYTES = 15 * 1024 * 1024;
