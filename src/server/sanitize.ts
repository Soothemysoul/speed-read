/**
 * Санитизация user-facing строк ошибок (review M2): полный baseUrl может
 * содержать секрет в пути/query («https://gw.example/v1/sk-SECRET-abc»),
 * а многие gateway возвращают в теле ошибки полученный Authorization назад.
 * Любой detail, уходящий в HTTP-ответ (/api/adapt/models 502, job.error в
 * 500/status:error), обязан пройти через этот модуль.
 */

/** Хост endpoint'а для витрин и сообщений; не-URL → '' (сырую строку наружу не отдаём). */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/**
 * Вырезать секреты из текста: sk-токены (OpenAI-формат, встречается и в путях),
 * «Bearer …», значения заголовков authorization/x-api-key (в т.ч. в JSON-эхе),
 * ключи в query (?api_key=…, ?token=…). Имена полей сохраняем — человеку нужен
 * контекст, значение — нет.
 */
export function redactAuth(text: string): string {
  return text
    .replace(/\bbearer\s+[^\s"',;}]+/gi, 'Bearer [redacted]')
    .replace(/\b(authorization|x-api-key)\b(\s*[:=]\s*)(?:bearer\s+)?["']?[^\s"',}\\]+["']?/gi, '$1$2[redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{3,}\b/gi, 'sk-[redacted]')
    .replace(/([?&](?:key|token|api_key|apikey|access_token)=)[^&\s"']+/gi, '$1[redacted]');
}

/** Control-символы (C0/C1) в пробелы: тело gateway не должно писать управляющую последовательность в лог/UI. */
// eslint-disable-next-line no-control-regex
function stripControl(text: string): string {
  return text.replace(/[\p{Cc}]/gu, ' ');
}

/** Финальный санитар detail-строки: секреты + control-символы. */
export function sanitizeDetail(text: string): string {
  return stripControl(redactAuth(text));
}

/**
 * Источник эха перед regex'ами: redact ДО усечения (иначе хвост токена
 * переживёт slice), а сам redact по мегабайтному телу — лишняя работа.
 */
const ECHO_SOURCE_CAP = 4_096;

/** Эхо тела gateway: redact → не более limit символов → control-символы. */
export function sanitizeEcho(body: string, limit = 200): string {
  const capped = body.length > ECHO_SOURCE_CAP ? body.slice(0, ECHO_SOURCE_CAP) : body;
  return sanitizeDetail(capped).slice(0, limit);
}
