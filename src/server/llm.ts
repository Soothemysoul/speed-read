import https from 'node:https';
import {
  DEFAULT_CHAT_PATH,
  DEFAULT_MAX_TOKENS,
  type LlmAuth,
  type LlmProfileStyle,
} from './config.ts';
import { hostOf, sanitizeDetail, sanitizeEcho } from './sanitize.ts';

/**
 * LLM-клиент AI-адаптации (план 4, T1; v2 — multi-provider).
 *
 * Сеть — ТОЛЬКО в gateway, явно настроенный пользователем в config.json
 * (plan 4 §GlobalConstraints: за пределы машины уходит текст открытого
 * документа, и только при opt-in). Все тесты идут через подменный `fetchImpl`
 * — сеть в тестах запрещена.
 *
 * Стили profile (§12.5):
 *  - 'openai' — POST join(baseUrl, chatPath ?? '/chat/completions'),
 *    Authorization: Bearer, ответ choices[0].message.content;
 *  - 'anthropic' — POST join(baseUrl, chatPath ?? '/messages') (baseUrl
 *    ВКЛЮЧАЕТ '/v1': https://api.anthropic.com/v1 + '/messages'),
 *    x-api-key + anthropic-version: 2023-06-01, тело {model, max_tokens,
 *    system, messages:[user|assistant]}, system-роли messages[] перекладываются
 *    в top-level `system`, ответ — конкатенация content[].text.
 *
 * Ошибки типизированы (`LlmError.kind`) — плашка в UI обязана назвать
 * причину («таймаут», «gateway вернул 401», …), а не «что-то пошло не так».
 */

export type LlmErrorKind = 'network' | 'timeout' | 'http' | 'bad-shape';

export class LlmError extends Error {
  readonly kind: LlmErrorKind;
  /** HTTP-статус для kind === 'http'. */
  readonly status?: number;
  // Явные поля вместо parameter properties: демон в dev-режиме запускается
  // `node src/server/daemon.ts`, а strip-only режим Node такое НЕ переваривает
  // (ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX, закреплено daemon.test.ts).
  constructor(kind: LlmErrorKind, message: string, status?: number) {
    super(message);
    this.name = 'LlmError';
    this.kind = kind;
    this.status = status;
  }
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** Минимальный срез ответа, нужный клиенту (совместим с node:fetch Response). */
export interface LlmResponseLike {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export interface LlmRequestInit {
  method: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
}

export type LlmFetch = (url: string, init: LlmRequestInit) => Promise<LlmResponseLike>;

/** Боевой транспорт; тесты подменяют через fetchImpl/ServerOptions.llmFetch. */
export const defaultLlmFetch: LlmFetch = (url, init) =>
  globalThis.fetch(url, init).then((r) => ({
    ok: r.ok,
    status: r.status,
    text: () => r.text(),
  }));

/**
 * TLS-настройки для корпоративных gateway (живая приёмка плана 4):
 * self-signed chain роняет node:fetch с SELF_SIGNED_CERT_IN_CHAIN, а
 * NODE_EXTRA_CA_CERTS работает только с рестартом процесса — демону поздно.
 * Поэтому для https endpoint с кастомным TLS ходим через node:https напрямую
 * (httpsFetch). НОВЫХ ЗАВИСИМОСТЕЙ нет: dispatcher (undici) из node не
 * экспортируется, а chat/completions без stream — маленький JSON, он и есть
 * весь протокол.
 */
export interface LlmTlsOptions {
  /** PEM корпоративного CA (contents of llm.ca file). */
  ca?: Buffer;
  /** llm.insecure: отключить проверку сертификата — только доверенный intranet. */
  rejectUnauthorized?: false;
}

/**
 * POST JSON через node:https с собственным агентом: чанки → буфер, 4xx/5xx
 * штатным ответом (kind http решает клиент), abort/destroy — по сигналу
 * chatCompletion (ошибки сети/таймаута мапит вызывающий, контракт LlmError
 * тот же, что у fetch).
 */
export function httpsFetch(url: string, init: LlmRequestInit, tls: LlmTlsOptions): Promise<LlmResponseLike> {
  return new Promise<LlmResponseLike>((resolve, reject) => {
    const agent = new https.Agent({
      ...(tls.ca ? { ca: tls.ca } : {}),
      rejectUnauthorized: tls.rejectUnauthorized !== false,
    });
    const req = https.request(
      url,
      { method: init.method, headers: init.headers, agent, signal: init.signal },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          const body = Buffer.concat(chunks).toString('utf8');
          resolve({
            ok: status >= 200 && status < 300,
            status,
            text: async () => body,
          });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject); // TLS-ошибка, ECONNREFUSED, AbortError — решает caller
    req.end(init.body);
  });
}

/**
 * LlmFetch, знающий про корпоративный TLS: https → httpsFetch со своими
 * опциями, http → обычный fetch (TLS там не о чем).
 */
export function makeTlsLlmFetch(tls: LlmTlsOptions): LlmFetch {
  return (url, init) => {
    let isHttps = false;
    try {
      isHttps = new URL(url).protocol === 'https:';
    } catch {
      /* не-URL отдадим fetch'у — он сам упадёт в kind network */
    }
    return isHttps ? httpsFetch(url, init, tls) : defaultLlmFetch(url, init);
  };
}

/** Разумный дефолт: адаптация секции не должна вешать job навсегда. */
export const DEFAULT_TIMEOUT_MS = 60_000;

/** Обязательный для Anthropic заголовок версии API (стабильный контракт). */
export const ANTHROPIC_VERSION = '2023-06-01';

/** Склеить baseUrl и путь без двойных/пропущенных слешей ('/v1' + '/messages' → '/v1/messages'). */
export function joinUrl(baseUrl: string, p: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/${p.replace(/^\/+/, '')}`;
}

/**
 * Заголовок авторизации по auth-режиму профиля ('none' / пустой ключ — ничего
 * не шлём: локальный gateway, контракт §12.5).
 */
export function authHeaders(auth: LlmAuth, key: string): Record<string, string> {
  if (key === '' || auth === 'none') return {};
  return auth === 'x-api-key' ? { 'x-api-key': key } : { authorization: `Bearer ${key}` };
}

export interface ChatCompletionRequest {
  baseUrl: string;
  model: string;
  /** API-ключ (resolveLlmKey); пустая строка — заголовок авторизации НЕ шлём. */
  key: string;
  messages: ChatMessage[];
  timeoutMs?: number;
  /** Plan 4 T1: для адаптационных промптов — 0.3. */
  temperature?: number;
  /**
   * Кастомный TLS для внутреннего gateway (ca и/или insecure). Без него и
   * без fetchImpl — обычный fetch, публичные endpoint не затронуты.
   */
  tls?: LlmTlsOptions;
  fetchImpl?: LlmFetch;
  // ── profile v2 (config.resolveProfile кладёт конкретику; optional —
  //    v1-вызовы и тесты живут без них: style==='openai', дефолтные пути) ──
  style?: LlmProfileStyle;
  /** путь POST'а относительно baseUrl; дефолт — DEFAULT_CHAT_PATH[style]. */
  chatPath?: string;
  /** способ авторизации; дефолт — bearer (openai) / x-api-key (anthropic). */
  auth?: LlmAuth;
  /** доп. заголовки профиля — применяются ПОСЛЕВЕРХ стилевых (могут перебить). */
  headers?: Record<string, string>;
  /** anthropic max_tokens (обязателен в API); дефолт — config.DEFAULT_MAX_TOKENS. */
  maxTokens?: number;
}

/**
 * Один chat-completion (openai- или anthropic-стиля): вернуть текст ответа.
 * Бросает LlmError с kind network | timeout | http | bad-shape.
 */
export async function chatCompletion(req: ChatCompletionRequest): Promise<string> {
  const style = req.style ?? 'openai';
  const auth = req.auth ?? (style === 'anthropic' ? 'x-api-key' : 'bearer');
  const url = joinUrl(req.baseUrl, req.chatPath ?? DEFAULT_CHAT_PATH[style]);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...authHeaders(auth, req.key),
    ...(style === 'anthropic' ? { 'anthropic-version': ANTHROPIC_VERSION } : {}),
    ...req.headers, // заголовки профиля — поверх (владелец вправе перебить хоть version)
  };
  const body =
    style === 'anthropic' ? anthropicBody(req) : openaiBody(req);

  const timeoutMs = req.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  // tls есть, fetchImpl нет → внутренний https-транспорт с корпоративным CA.
  const transport = req.fetchImpl ?? (req.tls ? makeTlsLlmFetch(req.tls) : defaultLlmFetch);
  let res: LlmResponseLike;
  try {
    res = await transport(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (e) {
    // abort() рождает AbortError внутри fetch: отличаем «сам отменили по
    // таймеру» от «сеть упала» по флагу сигнала — reason у ошибки читаем
    // плохо (node/web по-разному). Review M2: в detail — только хост,
    // полный baseUrl может содержать токен в пути/query.
    if (controller.signal.aborted) {
      const host = hostOf(req.baseUrl);
      throw new LlmError('timeout', `gateway ${host === '' ? '(unknown)' : host} не ответил за ${timeoutMs} мс`);
    }
    throw new LlmError('network', `gateway недоступен: ${sanitizeDetail(e instanceof Error ? e.message : String(e))}`);
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    let detail = '';
    try {
      // M2: redact ДО усечения до 200 — gateway часто шлют назад Authorization
      // в теле ошибки; control-символы из тела не должны уезжать в UI.
      detail = sanitizeEcho(await res.text());
    } catch {
      /* тело может быть недоступно — статус важнее */
    }
    throw new LlmError(
      'http',
      `gateway вернул ${res.status}${detail === '' ? '' : `: ${detail}`}`,
      res.status,
    );
  }

  let json: unknown;
  try {
    json = JSON.parse(await res.text());
  } catch {
    throw new LlmError('bad-shape', 'gateway вернул не JSON');
  }
  const content = style === 'anthropic' ? pickAnthropicText(json) : pickChoiceContent(json);
  if (content === null) {
    throw new LlmError(
      'bad-shape',
      style === 'anthropic'
        ? 'в ответе gateway нет content[] с текстовыми блоками'
        : 'в ответе gateway нет choices[0].message.content',
    );
  }
  return content;
}

/** OpenAI-совместимое тело: model/messages/temperature — как в v1. */
function openaiBody(req: ChatCompletionRequest): Record<string, unknown> {
  return {
    model: req.model,
    messages: req.messages,
    temperature: req.temperature ?? 0.3,
  };
}

/**
 * Anthropic Messages API: system-роли НЕ бывает в messages — все system-сообщения
 * склеиваются в top-level `system`, в messages остаются user/assistant попарно.
 * max_tokens обязателен в API — профиль не задал, берём DEFAULT_MAX_TOKENS
 * (через config.resolveProfile: 8192).
 */
function anthropicBody(req: ChatCompletionRequest): Record<string, unknown> {
  const systems: string[] = [];
  const turns: { role: 'user' | 'assistant'; content: string }[] = [];
  for (const m of req.messages) {
    if (m.role === 'system') systems.push(m.content);
    else turns.push({ role: m.role, content: m.content });
  }
  const body: Record<string, unknown> = {
    model: req.model,
    max_tokens: req.maxTokens ?? DEFAULT_MAX_TOKENS,
    messages: turns,
    temperature: req.temperature ?? 0.3,
  };
  if (systems.length > 0) body.system = systems.join('\n\n');
  return body;
}

/** choices[0].message.content строка — или null (unknown-навигация без any). */
function pickChoiceContent(json: unknown): string | null {
  if (typeof json !== 'object' || json === null) return null;
  const choices = (json as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0];
  if (typeof first !== 'object' || first === null) return null;
  const message = (first as { message?: unknown }).message;
  if (typeof message !== 'object' || message === null) return null;
  const content = (message as { content?: unknown }).content;
  return typeof content === 'string' ? content : null;
}

/**
 * Anthropic-ответ: {content:[{type:'text',text:'…'},…]}. Конкатенируем все
 * текстовые блоки (thinking/tool_use без text — пропускаются); content не
 * массив или ни одного текстового поля — null → bad-shape.
 */
function pickAnthropicText(json: unknown): string | null {
  if (typeof json !== 'object' || json === null) return null;
  const content = (json as { content?: unknown }).content;
  if (!Array.isArray(content)) return null;
  const texts: string[] = [];
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue;
    const b = block as { type?: unknown; text?: unknown };
    if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text);
  }
  return texts.length > 0 ? texts.join('') : null;
}
