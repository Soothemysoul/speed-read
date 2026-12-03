/**
 * Контракт панель ↔ worker для двух режимов чтения («Как есть» / «Адаптировано»).
 * Единственный файл, где схема описана один раз: augmentation'ом `PluginRequests`
 * / `PluginPanelEvents` (orca-services typings) она типизует и `panels.handle`
 * в worker'е, и `orca.plugin.request/on` в editor-фрейме — end-to-end.
 *
 * Схема (plugin.request — один ответ на запрос, поэтому):
 *  1. панель шлёт `adapt-text` {content} — worker сам стартует job у демона
 *     и СРАЗУ отвечает {state:'started', jobId, done, total} (или {state:'ready',
 *     content} при попадании в свой кэш / дисковый кэш сервера);
 *  2. worker поллит GET /api/adapt-text?job= и постит события панели:
 *     `adapt-progress` {jobId, done, total} → `adapt-ready` {jobId}
 *     | `adapt-error` {jobId, detail};
 *  3. по `adapt-ready` панель шлёт `adapt-result` {content} — тот же get-or-start:
 *     готовый текст из кэша worker'а (Map<sha1(content), text>), иначе повторный
 *     POST (дисковый кэш демона отдаст 200; job перезапустится при необходимости).
 */

export type AdaptInput = { content: string }

/** Ответ обоих запросов (`adapt-text` и `adapt-result`). */
export type AdaptStart =
  | { state: 'ready'; content: string }
  | { state: 'started'; jobId: string; done: number; total: number }
  | {
      state: 'error'
      /** no_daemon — нет server.json; daemon_unreachable — демона нет на порту;
       *  no_llm_config — 503; daemon_error — прочий сбой (detail). */
      error: 'no_daemon' | 'no_llm_config' | 'daemon_unreachable' | 'daemon_error'
      detail?: string
    }

export type AdaptProgress = { jobId: string; done: number; total: number }
export type AdaptDone = { jobId: string }
export type AdaptFailed = { jobId: string; detail: string }

declare module 'orca' {
  interface PluginRequests {
    'adapt-text': { input: AdaptInput; output: AdaptStart }
    'adapt-result': { input: AdaptInput; output: AdaptStart }
  }
  interface PluginPanelEvents {
    'adapt-progress': AdaptProgress
    'adapt-ready': AdaptDone
    'adapt-error': AdaptFailed
  }
}
