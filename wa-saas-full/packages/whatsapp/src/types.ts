/**
 * Токен доступа — свой у каждой компании (её WhatsApp Business Account).
 * Мок его игнорирует, Cloud API без него не отправит ни одного сообщения.
 */
export interface SendAuth {
  accessToken?: string;
}

export interface OutboundTextMessage extends SendAuth {
  phoneNumberId: string;
  to: string;
  text: string;
}

export interface OutboundTemplateMessage extends SendAuth {
  phoneNumberId: string;
  to: string;
  templateName: string;
  languageCode: string;
  variables?: string[];
}

/** Фото, видео или файл от менеджера. Файл сначала загружается в Meta, потом уходит по её id. */
export interface OutboundMediaMessage extends SendAuth {
  phoneNumberId: string;
  to: string;
  kind: 'image' | 'video' | 'document' | 'audio';
  data: Buffer;
  mimeType: string;
  fileName?: string;
  caption?: string;
  /** Голосовое (Ogg/Opus): у клиента — с микрофоном, как записанное в WhatsApp. */
  voice?: boolean;
}

export interface SendResult {
  providerMessageId: string;
}

export interface InboundMessage {
  providerMessageId: string;
  phoneNumberId: string;
  from: string;
  profileName?: string;
  type: 'text' | 'image' | 'audio' | 'video' | 'document' | 'location' | 'unsupported';
  text?: string;
  mediaId?: string;
  mediaMimeType?: string;
  /** Имя файла у документа. */
  fileName?: string;
  /** Клиент пришёл с рекламы «Написать в WhatsApp» (Click-to-WhatsApp). */
  referral?: AdReferral;
  timestamp: Date;
}

/** Откуда пришёл клиент: объявление или пост, по которому он нажал «Написать». */
export interface AdReferral {
  /** ad — объявление, post — публикация. */
  sourceType?: string;
  sourceId?: string;
  sourceUrl?: string;
  /** Заголовок объявления — по нему владелец узнаёт рекламу. */
  headline?: string;
  body?: string;
  ctwaClid?: string;
}

/**
 * Сообщение, которое менеджер отправил клиенту сам — из приложения
 * WhatsApp Business на телефоне (режим Coexistence). Meta присылает его
 * копию событием smb_message_echoes.
 */
export interface EchoMessage {
  providerMessageId: string;
  phoneNumberId: string;
  /** Номер клиента. */
  to: string;
  type: InboundMessage['type'];
  text?: string;
  mediaId?: string;
  mediaMimeType?: string;
  fileName?: string;
  timestamp: Date;
}

/** Статус ранее отправленного нами сообщения: sent → delivered → read, или failed. */
export interface StatusUpdate {
  providerMessageId: string;
  phoneNumberId: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  timestamp: Date;
  errorCode?: string;
  errorTitle?: string;
}

/** Номер в Meta, как его видит Cloud API. */
export interface PhoneNumberInfo {
  displayPhoneNumber: string;
  verifiedName: string | null;
  qualityRating: string | null;
  messagingLimit: string | null;
}

/**
 * Единственная точка соприкосновения с WhatsApp. Мок и Cloud API реализуют
 * один интерфейс — переключение делается переменной окружения, а не правкой
 * бизнес-логики.
 */
export interface WhatsAppProvider {
  readonly name: string;
  sendText(message: OutboundTextMessage): Promise<SendResult>;
  sendTemplate(message: OutboundTemplateMessage): Promise<SendResult>;
  /** Загрузить файл в Meta и отправить его клиенту. */
  sendMedia(message: OutboundMediaMessage): Promise<SendResult & { mediaId: string }>;
  verifySignature(rawBody: string, signatureHeader: string | null): boolean;
  parseWebhook(payload: unknown): InboundMessage[];
  parseStatuses(payload: unknown): StatusUpdate[];
  /** Ответы менеджера с телефона (Coexistence). */
  parseEchoes(payload: unknown): EchoMessage[];
  /** Синие галочки у клиента. Не критично: сбой только пишется в лог. */
  markRead(input: SendAuth & { phoneNumberId: string; providerMessageId: string }): Promise<void>;
  /** Проверка токена и номера при подключении. */
  getPhoneNumber(input: SendAuth & { phoneNumberId: string }): Promise<PhoneNumberInfo>;
  /** Подписка нашего приложения на вебхуки WABA — без неё входящие не придут. */
  subscribeApp(input: SendAuth & { wabaId: string }): Promise<void>;
  /** Регистрация номера в Cloud API (PIN двухэтапной проверки). */
  registerNumber(input: SendAuth & { phoneNumberId: string; pin: string }): Promise<void>;
  /** Вложение из входящего сообщения (голосовое, фото). Токен — WABA компании. */
  downloadMedia(params: { mediaId: string; accessToken: string | null; maxBytes?: number }): Promise<{ data: Buffer; mimeType: string }>;
}

/**
 * Ошибка Meta, разобранная до понятного менеджеру текста. `retryable` —
 * имеет ли смысл повторить позже (лимиты, сбой на стороне Meta).
 */
export class WhatsAppSendError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly userMessage: string,
    public readonly retryable: boolean,
    /** Токен недействителен — компании нужно переподключить номер. */
    public readonly authProblem = false,
  ) {
    super(message);
    this.name = 'WhatsAppSendError';
  }
}
