/**
 * Маршруты SPA — единый источник имён hash-параметров для CLI и web.
 *
 * src/cli/index.ts (readUrl) импортирует отсюда константы: CLI печатает
 * ссылку, SPA её же и разбирает — разъехаться они могут только вместе.
 * (Модуль Node-safe: без DOM, переживает сборку tsconfig.cli.json.)
 *
 * Polish task 11: лежит в src/shared, а не в src/web, — общий контракт
 * эмитится tsc в dist/shared/ вне vite-овского outDir (dist/web), и
 * `vite build` больше не обязан беречь чужие файлы (emptyOutDir:false снят).
 */

export const READ_HASH_PATH = '/read';
export const PARAM_FILE = 'file';
export const PARAM_WPM = 'wpm';
export const PARAM_FLOW = 'flow';
/** CLI пишет flow=1 при --no-pause-headings; flow=0 — явное «паузировать». */
export const FLOW_VALUE = '1';
/** План 4 T4: вариант «адаптировано». CLI пишет adapt=1 при --adapt; других написаний нет. */
export const PARAM_ADAPT = 'adapt';
export const ADAPT_VALUE = '1';

export type Route =
  | { route: 'read'; file: string; wpm?: number; flow?: boolean; adapt?: boolean }
  | { route: 'recents' };

/**
 * Разобрать location.hash ('#/read?file=…&wpm=…&flow=…&adapt=…').
 * Всё, что не читалка с неотсутствующим file, — Recents.
 * wpm: NaN-guard → поля просто нет; range-валидация — дело потребителя
 * (store.loadSettings/clamp), здесь только «число или ничего».
 * adapt — флаг варианта (план 4): 1 → true, прочее → false, нет параметра → поля нет.
 */
export function parseHash(hash: string): Route {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  const q = raw.indexOf('?');
  const path = (q === -1 ? raw : raw.slice(0, q)).replace(/^\/+/, '');
  if (path !== 'read') return { route: 'recents' };

  const params = new URLSearchParams(q === -1 ? '' : raw.slice(q + 1));
  const file = params.get(PARAM_FILE)?.trim() ?? '';
  if (!file) return { route: 'recents' };

  const route: Route = { route: 'read', file };
  const wpmRaw = params.get(PARAM_WPM);
  if (wpmRaw !== null && wpmRaw.trim() !== '') {
    const wpm = Number(wpmRaw);
    if (Number.isFinite(wpm)) route.wpm = wpm;
  }
  if (params.has(PARAM_FLOW)) route.flow = params.get(PARAM_FLOW) === FLOW_VALUE;
  if (params.has(PARAM_ADAPT)) route.adapt = params.get(PARAM_ADAPT) === ADAPT_VALUE;
  return route;
}
