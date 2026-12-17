import path from 'node:path';
import type { CliDeps, FetchInit, FetchResponseLike } from './deps.ts';
import { publicationMode, withActivationLock } from './activation.ts';
import { ensureServer } from './ensure.ts';
import { openOrca, openSystemBrowser } from './open.ts';
import {
  ADAPT_VALUE,
  PARAM_ADAPT,
  PARAM_FILE,
  READ_HASH_PATH,
} from '../shared/routes.ts';

/**
 * `sr inbox …` / `sr library` — клиент центральной библиотеки чтения
 * (план 5). Тонкий слой над HTTP-контрактом демона:
 *
 *   GET    /api/library          → {items:[{id,title,kind,project,path,addedAt,adapt}]}
 *   POST   /api/library          → 201 {item} | 400 bad_source | 413 too_large
 *                                  (необязательный boolean adapt: false — «читать как есть»)
 *   DELETE /api/library/<id>     → {ok:true} | 404 not_found
 *
 * Демон поднимается тем же ensureServer, что у `sr <file>`, вкладка открывается
 * тем же orca/системным браузером (open.ts). Чтение — существующим маршрутом
 * #/read?file=…&adapt=1, ничего нового CLI не выдумывает.
 */

export interface LibraryItem {
  sourceId?: string;
  id: string;
  title: string;
  kind: string;
  project: string;
  path: string;
  /** ISO-строка (контракт сервера); ms-epoch тоже переживём. */
  addedAt: string | number;
  /**
   * false — документ уже адаптирован агентом, читать как есть; true — гнать
   * через пайплайн. Легаси-записи поля не имеют → считаем true.
   */
  adapt?: boolean;
}

/**
 * SPA-маршрут библиотеки. Константа живёт здесь, а не в shared/routes.ts,
 * потому что её владелец — параллельный web-worker (план 5, T3): после
 * мержа имеет смысл переезд в общий контракт.
 */
export const LIBRARY_HASH_PATH = '/library';

export const LIBRARY_API_PATH = '/api/library';
export const LIBRARY_KINDS = ['answer', 'spec', 'doc'] as const;

export function libraryIndexUrl(baseUrl: string): string {
  return `${baseUrl}/#${LIBRARY_HASH_PATH}`;
}

/**
 * Та же ссылка читалки, что печатает `sr <file> --adapt`, но path берётся из
 * item. adapt=false (редизайн 5.1 §1) — «читать как есть», без &adapt=1.
 */
export function libraryReadUrl(baseUrl: string, file: string, adapt = true): string {
  const query = `${PARAM_FILE}=${encodeURIComponent(file)}` + (adapt ? `&${PARAM_ADAPT}=${ADAPT_VALUE}` : '');
  return `${baseUrl}/#${READ_HASH_PATH}?${query}`;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// ── мелкие чистые хелперы (тестируются напрямую) ────────────────────────────

function baseName(p: string): string {
  const parts = p.split(/[\\/]+/).filter((s) => s.length > 0);
  return parts[parts.length - 1] ?? p;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** ISO/epoch → «YYYY-MM-DD HH:MM» (локальное время); нечитаемое — как есть. */
export function formatAddedAt(raw: string | number): string {
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return String(raw);
  return (
    `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` +
    ` ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  );
}

/** Таблица list: заголовок + строки, колонки выровнены по максимуму. */
export function formatLibraryTable(items: LibraryItem[]): string[] {
  const header = ['id', 'kind', 'адапт', 'project', 'title', 'дата'];
  const rows = items.map((it) => [
    it.id,
    it.kind,
    it.adapt === false ? '—' : '✨', // легаси без поля — true
    it.project,
    it.title,
    formatAddedAt(it.addedAt),
  ]);
  const widths = header.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => [...r[i]!].length)),
  );
  const line = (cells: string[]): string =>
    cells
      .map((c, i) => c.padEnd(widths[i]!, ' '))
      .join('  ')
      .trimEnd();
  return [line(header), ...rows.map(line)];
}

/**
 * Имя проекта: явный флаг → он; иначе имя основного репозитория (тот же spawnSync,
 * что у open.ts); иначе basename cwd. Ошибки git (нет репозитория, нет bина
 * в PATH) молча съедаются — fallback обязан сработать в любом каталоге.
 */
export function resolveProject(deps: CliDeps, explicit?: string): string {
  const trimmed = explicit?.trim();
  if (trimmed) return trimmed;
  try {
    const r = deps.spawnSync('git', ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], { cwd: deps.cwd });
    if (!r.error && r.status === 0) {
      const [root, common] = r.stdout.trim().split(/\r?\n/);
      if (common && baseName(common) === '.git') return baseName(common.replace(/[\\/]\.git$/, ''));
      if (root) return baseName(root);
    }
  } catch {
    /* git недоступен — уходим в cwd */
  }
  return baseName(deps.cwd);
}

// ── HTTP ────────────────────────────────────────────────────────────────────

interface HttpResult {
  status: number;
  body: unknown;
}

/** @throws Error «библиотека недоступна: …» — сеть/таймаут, живой демон не обязан. */
async function http(
  deps: CliDeps,
  url: string,
  init: Omit<FetchInit, 'signal'> = {},
): Promise<HttpResult> {
  let res: FetchResponseLike;
  try {
    res = await deps.fetch(url, { ...init, signal: requestSignal() });
  } catch (e) {
    throw new Error(`sr: библиотека недоступна: ${errorMessage(e)}`);
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    body = undefined; // DELETE без тела — не повод падать, статус скажет всё
  }
  return { status: res.status, body };
}

function requestSignal(): AbortSignal | undefined {
  try {
    return typeof AbortSignal === 'function' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(LIBRARY_REQUEST_TIMEOUT_MS)
      : undefined;
  } catch {
    return undefined;
  }
}

/** POST копирует файл в хранилище — секунда с health-таймаута тут мала. */
export const LIBRARY_REQUEST_TIMEOUT_MS = 15_000;

function serverErrorText(res: HttpResult): string {
  const o = res.body as { error?: unknown } | null;
  const code = o && typeof o === 'object' && typeof o.error === 'string' ? `: ${o.error}` : '';
  return `sr: библиотека ответила ${res.status}${code}`;
}

function parseItems(body: unknown): LibraryItem[] {
  const items = (body as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return [];
  return items.filter(isLibraryItem);
}

function isLibraryItem(v: unknown): v is LibraryItem {
  const o = v as Partial<LibraryItem> | null;
  return (
    !!o &&
    typeof o.id === 'string' &&
    typeof o.title === 'string' &&
    typeof o.kind === 'string' &&
    typeof o.project === 'string' &&
    typeof o.path === 'string' &&
    (typeof o.addedAt === 'string' || typeof o.addedAt === 'number')
  );
}

/** Открыть ссылку тем же порядком, что `sr <file>`: orca → системный браузер + URL. */
function openUrl(url: string, deps: CliDeps): void {
  if (openOrca(url, deps)) return;
  openSystemBrowser(url, deps);
  deps.stdout(url);
}

// ── команды ─────────────────────────────────────────────────────────────────

export interface PushOptions {
  requested?: boolean;
  sourceId?: string;
  title?: string;
  kind?: string;
  project?: string;
  /** true (--adapted): агент уже адаптировал — шлём adapt:false, читаем как есть. */
  adapted?: boolean;
  /** false при --no-open: напечатать ссылку на сохранённую копию. */
  open: boolean;
}

export async function runInboxPush(
  file: string,
  o: PushOptions,
  deps: CliDeps,
): Promise<number> {
  if (o.requested || (o.kind !== 'answer' && o.kind !== 'spec')) return pushFile(file, o, deps);

  // Serialize automatic pushes with mode changes, including while the daemon starts.
  return withActivationLock(deps, async () => {
    if (publicationMode(deps.home) === 'on-demand') {
      deps.stderr('sr: on-demand — публикация пропущена. Добавляйте --requested только по явной просьбе владельца.');
      return 1;
    }
    return pushFile(file, o, deps);
  });
}

async function pushFile(file: string, o: PushOptions, deps: CliDeps): Promise<number> {
  const abs = path.resolve(deps.cwd, file);
  const project = resolveProject(deps, o.project);

  let baseUrl: string;
  try {
    baseUrl = (await ensureServer(deps)).baseUrl;
  } catch (e) {
    deps.stderr(`sr: ${errorMessage(e)}`);
    return 1;
  }

  const payload: Record<string, string | boolean> = { sourcePath: abs, project };
  if (o.title?.trim()) payload.title = o.title.trim();
  if (o.kind) payload.kind = o.kind;
  if (o.sourceId !== undefined) payload.sourceId = o.sourceId;
  // без флага ключа adapt вообще нет — default (true) держит сервер
  if (o.adapted) payload.adapt = false;

  let res: HttpResult;
  try {
    res = await http(deps, `${baseUrl}${LIBRARY_API_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    deps.stderr(errorMessage(e));
    return 1;
  }

  if (res.status === 400) {
    deps.stderr(`sr: сервер отклонил источник (bad_source): ${abs}`);
    return 1;
  }
  if (res.status === 413) {
    deps.stderr(`sr: файл слишком большой для библиотеки (too_large): ${abs}`);
    return 1;
  }
  if (res.status !== 201) {
    deps.stderr(serverErrorText(res));
    return 1;
  }
  const item = (res.body as { item?: unknown } | null)?.item;
  if (!isLibraryItem(item)) {
    deps.stderr('sr: неожиданный ответ сервера: нет поля item');
    return 1;
  }

  if (o.sourceId !== undefined && item.sourceId !== o.sourceId) {
    deps.stderr('sr: идентификатор хода в подтверждении демона не совпадает с отправленным');
    return 1;
  }
  deps.stdout(
    `добавлено: ${item.id} — ${item.title} [${item.kind}]` + (o.adapted ? ' (готово к чтению)' : ''),
  );
  const url = libraryReadUrl(baseUrl, item.path, item.adapt ?? !o.adapted);
  if (o.open) openUrl(url, deps);
  else deps.stdout(url);
  return 0;
}

export async function runInboxList(
  o: { json: boolean },
  deps: CliDeps,
): Promise<number> {
  let baseUrl: string;
  try {
    baseUrl = (await ensureServer(deps)).baseUrl;
  } catch (e) {
    deps.stderr(`sr: ${errorMessage(e)}`);
    return 1;
  }
  let res: HttpResult;
  try {
    res = await http(deps, `${baseUrl}${LIBRARY_API_PATH}`);
  } catch (e) {
    deps.stderr(errorMessage(e));
    return 1;
  }
  if (res.status !== 200) {
    deps.stderr(serverErrorText(res));
    return 1;
  }
  if (o.json) {
    deps.stdout(JSON.stringify(res.body ?? { items: [] }));
    return 0;
  }
  const items = parseItems(res.body);
  if (items.length === 0) {
    deps.stdout('библиотека пуста');
    return 0;
  }
  for (const line of formatLibraryTable(items)) deps.stdout(line);
  return 0;
}

export async function runInboxRm(idPrefix: string, deps: CliDeps): Promise<number> {
  // пустой префикс матчит startsWith('') ВЕСЬ список — удалять нечего, и сети не трогаем
  if (idPrefix.trim() === '') {
    deps.stderr('sr: префикс id пуст — уточни, какую запись удалять (sr inbox list)');
    return 1;
  }
  let baseUrl: string;
  try {
    baseUrl = (await ensureServer(deps)).baseUrl;
  } catch (e) {
    deps.stderr(`sr: ${errorMessage(e)}`);
    return 1;
  }
  let res: HttpResult;
  try {
    res = await http(deps, `${baseUrl}${LIBRARY_API_PATH}`);
  } catch (e) {
    deps.stderr(errorMessage(e));
    return 1;
  }
  if (res.status !== 200) {
    deps.stderr(serverErrorText(res));
    return 1;
  }

  const matches = parseItems(res.body).filter((it) => it.id.startsWith(idPrefix));
  if (matches.length === 0) {
    deps.stderr(`sr: не найдено: ${idPrefix}`);
    return 1;
  }
  if (matches.length > 1) {
    const listing = matches.map((m) => `${m.id} (${m.title})`).join(', ');
    deps.stderr(`sr: неоднозначно: ${idPrefix} — ${listing}`);
    return 1;
  }
  const target = matches[0]!;

  let del: HttpResult;
  try {
    del = await http(deps, `${baseUrl}${LIBRARY_API_PATH}/${encodeURIComponent(target.id)}`, {
      method: 'DELETE',
    });
  } catch (e) {
    deps.stderr(errorMessage(e));
    return 1;
  }
  if (del.status === 404) {
    deps.stderr(`sr: не найдено: ${target.id}`);
    return 1;
  }
  if (del.status !== 200) {
    deps.stderr(serverErrorText(del));
    return 1;
  }
  deps.stdout(`удалено: ${target.id} — ${target.title}`);
  return 0;
}

export async function runLibrary(deps: CliDeps): Promise<number> {
  let baseUrl: string;
  try {
    baseUrl = (await ensureServer(deps)).baseUrl;
  } catch (e) {
    deps.stderr(`sr: ${errorMessage(e)}`);
    return 1;
  }
  openUrl(libraryIndexUrl(baseUrl), deps);
  return 0;
}
