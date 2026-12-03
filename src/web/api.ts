import type { RecentEntry } from '../server/app.ts';

/**
 * HTTP-клиенты SPA к демону (spec §2.2): GET /api/doc, GET /api/stat, GET /api/recent,
 * GET /api/adapted (план 4, spec §12).
 *
 * Никакого throw'а в штатных отказах: сеть легла, 404, битое тело — всё
 * возвращается {ok:false,status,code} и рисуется error-card'ой (task 11).
 * fetch инжектируется вторым аргументом — тесты мокируют без сервера.
 */

export type FetchImpl = (input: string, init?: RequestInit) => Promise<Response>;

export interface DocData {
  /** realpath от сервера — прогресс ключуем ИМ им (task 11) */
  path: string;
  mtimeMs: number;
  size: number;
  content: string;
}

export type ApiResult<T> = { ok: true; data: T } | { ok: false; status: number; code: string };

const NETWORK: ApiResult<never> = { ok: false, status: 0, code: 'network' };

/** status → код, когда тело не JSON или в нём нет {error}. */
const unknownCode = (status: number): string => (status >= 200 && status < 300 ? 'bad_payload' : 'unknown');

async function getJson(url: string, fetchImpl: FetchImpl): Promise<{ status: number; body: unknown } | null> {
  let res: Response;
  try {
    res = await fetchImpl(url);
  } catch {
    return null; // сеть — единственный случай без status
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { status: res.status, body: undefined };
  }
  return { status: res.status, body };
}

function errorOf(status: number, body: unknown): ApiResult<never> {
  const code =
    body !== null && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
      ? (body as { error: string }).error
      : unknownCode(status);
  return { ok: false, status, code };
}

const isDocData = (b: unknown): b is DocData =>
  typeof b === 'object' &&
  b !== null &&
  typeof (b as DocData).path === 'string' &&
  typeof (b as DocData).mtimeMs === 'number' &&
  typeof (b as DocData).size === 'number' &&
  typeof (b as DocData).content === 'string';

export async function fetchDoc(
  path: string,
  fetchImpl: FetchImpl = (input) => fetch(input),
): Promise<ApiResult<DocData>> {
  const r = await getJson('/api/doc?path=' + encodeURIComponent(path), fetchImpl);
  if (r === null) return { ...NETWORK };
  if (r.status < 200 || r.status >= 300) return errorOf(r.status, r.body);
  if (!isDocData(r.body)) return errorOf(r.status, undefined);
  return { ok: true, data: r.body };
}

/**
 * Ответ GET /api/stat — «что с файлом по пути» без тела. Только он нужен
 * mtime-опросу читалки: /api/doc на каждый опрос тянул бы до 2 МБ контента и
 * трогал recent.json (review task-1112 I-1).
 */
export interface StatData {
  mtimeMs: number;
  size: number;
}

const isStatData = (b: unknown): b is StatData =>
  typeof b === 'object' &&
  b !== null &&
  typeof (b as StatData).mtimeMs === 'number' &&
  Number.isFinite((b as StatData).mtimeMs) &&
  typeof (b as StatData).size === 'number' &&
  Number.isFinite((b as StatData).size);

export async function fetchStat(
  path: string,
  fetchImpl: FetchImpl = (input) => fetch(input),
): Promise<ApiResult<StatData>> {
  const r = await getJson('/api/stat?path=' + encodeURIComponent(path), fetchImpl);
  if (r === null) return { ...NETWORK };
  if (r.status < 200 || r.status >= 300) return errorOf(r.status, r.body);
  if (!isStatData(r.body)) return errorOf(r.status, undefined);
  return { ok: true, data: r.body };
}

// ── /api/adapted (план 4 T5) ────────────────────────────────────────────────

/**
 * Результат GET /api/adapted?path= (контракт сервера — app.ts handleAdapted):
 *  - ready    — 200 {content}: кэш-хит или job done (пустой документ — content:"");
 *  - adapting — 202 {status:'adapting',doneSections,totalSections}: job лениво
 *    стартован этим же GET, прогресс — поллинг тем же URL;
 *  - error    — 500 {error:'adapt_failed',detail}, 503 {error:'no_llm_config'},
 *    400/404/413 (коды как /api/doc), network, либо битый контракт (bad_payload).
 */
export type AdaptResult =
  | { kind: 'ready'; content: string }
  | { kind: 'adapting'; done: number; total: number }
  | { kind: 'error'; code: string; detail?: string };

const asRecord = (b: unknown): Record<string, unknown> =>
  typeof b === 'object' && b !== null ? (b as Record<string, unknown>) : {};

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** После adapt_failed только явный POST заменяет ошибочный job. */
export async function fetchAdapted(
  path: string,
  fetchImpl: FetchImpl = fetch,
  retry = false,
): Promise<AdaptResult> {
  const endpoint = retry ? '/api/adapted/retry' : '/api/adapted';
  const r = await getJson(
    endpoint + '?path=' + encodeURIComponent(path),
    retry ? (input) => fetchImpl(input, { method: 'POST' }) : fetchImpl,
  );
  if (r === null) return { kind: 'error', code: 'network' };
  const rec = asRecord(r.body);
  if (r.status >= 200 && r.status < 300) {
    if (r.status === 202) {
      if (rec.status === 'adapting' && isNum(rec.doneSections) && isNum(rec.totalSections)) {
        return { kind: 'adapting', done: rec.doneSections, total: rec.totalSections };
      }
      return { kind: 'error', code: 'bad_payload' };
    }
    if (typeof rec.content === 'string') return { kind: 'ready', content: rec.content };
    return { kind: 'error', code: 'bad_payload' };
  }
  const code = typeof rec.error === 'string' ? rec.error : unknownCode(r.status);
  const detail = typeof rec.detail === 'string' ? rec.detail : undefined;
  return detail === undefined ? { kind: 'error', code } : { kind: 'error', code, detail };
}

const isRecentList = (b: unknown): b is RecentEntry[] =>
  Array.isArray(b) &&
  b.every(
    (e) =>
      typeof e === 'object' &&
      e !== null &&
      typeof (e as RecentEntry).path === 'string' &&
      typeof (e as RecentEntry).mtimeMs === 'number' &&
      typeof (e as RecentEntry).lastOpened === 'number',
  );

export async function fetchRecent(
  fetchImpl: FetchImpl = (input) => fetch(input),
): Promise<ApiResult<RecentEntry[]>> {
  const r = await getJson('/api/recent', fetchImpl);
  if (r === null) return { ...NETWORK };
  if (r.status < 200 || r.status >= 300) return errorOf(r.status, r.body);
  if (!isRecentList(r.body)) return errorOf(r.status, undefined);
  return { ok: true, data: r.body };
}

// ── /api/adapt/models + /api/adapt/model (панель ⚙, «Модель ИИ-адаптации») ──

/**
 * Витрина профиля из GET /api/adapt/models (контракт v2, app.ts handleAdaptModelsGet).
 * КЛЮЧЕЙ ЗДЕСЬ НЕТ по построению: сервер маскирует baseUrl до host и не отдаёт
 * headers/key, а fetchAdaptModels дополнительно ВЫБРАЛИВАЕТ известные поля —
 * случайно просочившийся секрет не доедет до DOM даже при утекшем контракте.
 */
export interface AdaptProfile {
  id: string;
  name?: string;
  style: string;
  host: string;
  model: string;
  /** false — профиль не поддерживает список моделей (listPath: null). */
  listPathAvailable: boolean;
}

/**
 * Результат GET /api/adapt/models (контракт сервера v2):
 *  - ok    — 200 {profiles, active, models, current}; модельный список
 *    проксируется ТОЛЬКО активного профиля: active.listPath === null →
 *    models:null (имя вводится вручную);
 *  - error — 503 {error:'no_llm_config'} (gateway не настроен), 502 gateway,
 *    404 и пр., network, либо битый контракт (bad_payload). Union без throw.
 */
export type AdaptModelsResult =
  | { kind: 'ok'; profiles: AdaptProfile[]; active: string; models: string[] | null; current: string }
  | { kind: 'error'; code: string };

const isProfileEntry = (v: unknown): v is AdaptProfile => {
  if (typeof v !== 'object' || v === null) return false;
  const p = v as Record<string, unknown>;
  return (
    typeof p.id === 'string' &&
    p.id !== '' &&
    typeof p.style === 'string' &&
    typeof p.host === 'string' &&
    typeof p.model === 'string' &&
    typeof p.listPathAvailable === 'boolean' &&
    (p.name === undefined || typeof p.name === 'string')
  );
};

const isModelsPayload = (b: unknown): b is {
  profiles: AdaptProfile[];
  active: string;
  models: string[] | null;
  current: string;
} => {
  if (typeof b !== 'object' || b === null) return false;
  const r = b as Record<string, unknown>;
  return (
    Array.isArray(r.profiles) &&
    // пустой список unacceptable: Chrome берёт активный через profiles[0]! → крэш на рендере
    r.profiles.length > 0 &&
    r.profiles.every(isProfileEntry) &&
    typeof r.active === 'string' &&
    typeof r.current === 'string' &&
    (r.models === null || (Array.isArray(r.models) && r.models.every((m) => typeof m === 'string')))
  );
};

/** known-fields-only: незнакомые поля ответа (в т.ч. секреты при утечке) отсекаются. */
const pickProfile = (p: AdaptProfile): AdaptProfile => ({
  id: p.id,
  ...(p.name !== undefined ? { name: p.name } : {}),
  style: p.style,
  host: p.host,
  model: p.model,
  listPathAvailable: p.listPathAvailable,
});

export async function fetchAdaptModels(
  fetchImpl: FetchImpl = (input) => fetch(input),
): Promise<AdaptModelsResult> {
  const r = await getJson('/api/adapt/models', fetchImpl);
  if (r === null) return { kind: 'error', code: 'network' };
  if (r.status >= 200 && r.status < 300) {
    return isModelsPayload(r.body)
      ? {
          kind: 'ok',
          profiles: r.body.profiles.map(pickProfile),
          active: r.body.active,
          models: r.body.models,
          current: r.body.current,
        }
      : { kind: 'error', code: 'bad_payload' };
  }
  const rec = asRecord(r.body);
  return { kind: 'error', code: typeof rec.error === 'string' ? rec.error : unknownCode(r.status) };
}

/** fetch с POST-init — для setAdaptModel (GET-клиенты выше принимают только URL). */
export type PostFetchImpl = (input: string, init: RequestInit) => Promise<Response>;

/**
 * POST /api/adapt/model {model, profile?} → 200 {ok:true,model}: true.
 * profile опущен — сервер правит АКТИВНЫЙ профиль; указанный — модель этого
 * профиля, llm.active при НЕ меняется (правка чужой модели не переключает
 * адаптацию). 404 unknown_profile, 503 no_llm_config, сеть, тело без ok —
 * false, без throw (панель показывает отсутствие фидбека).
 */
export async function setAdaptModel(
  model: string,
  profile?: string,
  fetchImpl: PostFetchImpl = (input, init) => fetch(input, init),
): Promise<boolean> {
  let res: Response;
  try {
    res = await fetchImpl('/api/adapt/model', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(profile === undefined ? { model } : { model, profile }),
    });
  } catch {
    return false;
  }
  if (res.status < 200 || res.status >= 300) return false;
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return false;
  }
  return asRecord(body).ok === true;
}

// ── /api/library (вью «Библиотека для быстрого чтения», #/library) ──────────

/**
 * Элемент GET /api/library (контракт сервера: {items:[…]}, сортировка
 * addedAt desc — на сервере, здесь НЕ пересортировываем). Тип живёт в web:
 * сервер делается параллельно, импорт его типов разъехался бы с моками тестов.
 */
export type LibraryKind = 'answer' | 'spec' | 'doc';

export interface LibraryItem {
  id: string;
  title: string;
  kind: LibraryKind;
  project: string;
  /** путь для ссылки '#/read?file=…&adapt=1' */
  path: string;
  /** ISO-строка добавления */
  addedAt: string;
  /**
   * Редизайн 5.1 §1: false — агент уже адаптировал, читать как есть (ссылка
   * без &adapt=1); true/undefined (легаси-сервер без поля) — через пайплайн.
   */
  adapt?: boolean;
}

/**
 * Результат GET /api/library: union без throw (стиль fetchAdapted) —
 * ok|error{code}; сеть → 'network', тело вне контракта → 'bad_payload'.
 */
export type LibraryResult = { kind: 'ok'; items: LibraryItem[] } | { kind: 'error'; code: string };

const LIBRARY_KINDS = new Set<string>(['answer', 'spec', 'doc']);

const isLibraryItem = (v: unknown): v is LibraryItem => {
  if (typeof v !== 'object' || v === null) return false;
  const e = v as Record<string, unknown>;
  return (
    typeof e.id === 'string' &&
    e.id !== '' &&
    typeof e.title === 'string' &&
    typeof e.project === 'string' &&
    typeof e.path === 'string' &&
    typeof e.addedAt === 'string' &&
    typeof e.kind === 'string' &&
    LIBRARY_KINDS.has(e.kind) &&
    // редизайн 5.1 §1: поле необязательное — старый сервер без него отдаёт
    // валидные записи, отбраковывать их нельзя (undefined ≡ adapt:true)
    (e.adapt === undefined || typeof e.adapt === 'boolean')
  );
};

export async function fetchLibrary(
  fetchImpl: FetchImpl = (input) => fetch(input),
): Promise<LibraryResult> {
  const r = await getJson('/api/library', fetchImpl);
  if (r === null) return { kind: 'error', code: 'network' };
  const rec = asRecord(r.body);
  if (r.status < 200 || r.status >= 300) {
    return { kind: 'error', code: typeof rec.error === 'string' ? rec.error : unknownCode(r.status) };
  }
  if (!Array.isArray(rec.items) || !rec.items.every(isLibraryItem)) return { kind: 'error', code: 'bad_payload' };
  return { kind: 'ok', items: rec.items };
}

/**
 * DELETE /api/library/<id> → 200 {ok:true} | 404. Boolean без throw
 * (стиль setAdaptModel): любой отказ (404, сеть, тело без ok) — false,
 * экран на false перечитывает список с сервера.
 */
export async function removeLibraryItem(
  id: string,
  fetchImpl: PostFetchImpl = (input, init) => fetch(input, init),
): Promise<boolean> {
  let res: Response;
  try {
    res = await fetchImpl('/api/library/' + encodeURIComponent(id), { method: 'DELETE' });
  } catch {
    return false;
  }
  if (res.status < 200 || res.status >= 300) return false;
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return false;
  }
  return asRecord(body).ok === true;
}
