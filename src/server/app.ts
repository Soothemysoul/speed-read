import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { validateDocPath, DOC_EXT_WHITELIST, MAX_DOC_BYTES } from './security.ts';
import type { DocFs, DocPathError } from './security.ts';
import {
  loadLlmConfig,
  resolveProfile,
  configFilePath,
  type ResolvedProfile,
} from './config.ts';
import { KeyError, resolveLlmKey } from './key.ts';
import {
  adaptCacheHash,
  adaptCachePath,
  adaptContentHash,
  adaptDocument,
  sectionCacheDir,
  splitForAdapt,
  type AdaptLlmTarget,
  type AdaptSection,
} from './adapt.ts';
import type { LlmFetch } from './llm.ts';
import { joinUrl } from './llm.ts';
import { hostOf, sanitizeDetail } from './sanitize.ts';
import { makeLlmTransportFactory, type LlmTransportFactory, type ProfileTlsSpec } from './transport.ts';
import {
  MODEL_LIST_TTL_MS,
  applyModelPatch,
  fetchModelList,
  validateModelId,
  type ModelListResult,
} from './models.ts';
import {
  makeLibraryCtx,
  enqueueLibrary,
  listLibrary,
  addToLibrary,
  deleteFromLibrary,
  type AddRequest,
  type LibraryCtx,
} from './library.ts';
import { writeFileAtomic } from './atomic.ts';

export { writeFileAtomic };

/**
 * HTTP-сервер speed-read — spec §2.2: маршруты.
 *
 *   GET /health            {ok, pid, version}
 *   GET /api/doc?path=<ab> {path, mtimeMs, size, content} | 400/404/413 {error}
 *   GET /api/stat?path=<ab> {mtimeMs, size} | 400/404 {error} — без тела и без recents
 *   GET /api/recent        [{path, mtimeMs, lastOpened}] — последние 20, новые сверху
 *   POST /api/adapted/retry?path=<ab> — повторить неудавшуюся попытку по явному запросу
 *   GET /api/adapted?path=<ab> — план 4 T3: ИИ-адаптированный вариант, см. handleAdapted
 *   POST /api/adapt-text   {content} → 202 job | 200 {content} кэш-хит — адаптация по
 *                          контенту (орка-customEditor не знает путь файла)
 *   GET /api/adapt-text?job=<id> — прогресс/результат job'а из POST
 *   GET /api/adapt/models  — каталог моделей gateway (кэш 10 мин), см. handleAdaptModelsGet
 *   POST /api/adapt/model  {model} → 200 — переключение модели в config.json без рестарта
 *   GET /api/library       — библиотека для быстрого чтения (план 5): {items} newest-first
 *   POST /api/library      {sourcePath,title?,kind?,project?} → 201 {item} — копия в хранилище
 *   DELETE /api/library/<id> → {ok:true} | 404 not_found
 *   GET /*                 статика собранной SPA из webRoot
 *
 * Bind: сервер НИКОГДА не слушает сам — слушатель поднимает `daemon.ts`, и
 * только на LOOPBACK_HOST. Цикл «сервер → arbitrary file read» держится этим
 * биндом + validateDocPath + allowlist заголовка Host (I-1: бинд от
 * DNS-rebinding НЕ защищает — вредный домен переезжает на 127.0.0.1).
 *
 * CSP (C-1): каждый отдаваемый файл идёт с `script-src 'self'`, так что даже
 * пропустивший куда-то `<img onerror>` не дотянется до сети и не подгрузит
 * чужой скрипт; `style-src 'unsafe-inline'` — UI сам пишет <style>.
 */

export const SERVER_VERSION = '3';
export const LOOPBACK_HOST = '127.0.0.1';

export interface ServerOptions {
  /** Каталог состояния: `server.json` / `recent.json` лежат здесь. */
  home: string;
  /** Корень статики (собранный `dist/web`). */
  webRoot: string;
  /**
   * FS для validateDocPath. Дефолт — настоящий `node:fs`; тестам нужен подвох,
   * чтобы проверить TOCTOU «валидатор увидел маленький размер → прочитали
   * больше 2 МБ» (T234 #7): размер ПОСЛЕ чтения перепроверяется понастоящему
   * прочитанным байтам, а не по обещанию stat.
   */
  docFs?: DocFs;
  /**
   * FS для чтения тела /api/doc по descriptor'у (task 3). Тестам нужен свап
   * «валидатор видел .md, а descriptor указывает на .exe» без symlink-правил
   * Windows — win-агностичная инъекция.
   */
  readFs?: DocReadFs;
  /**
   * Окружение для AI-адаптации (план 4): ключ gateway — из `SR_LLM_KEY`,
   * иначе из запуска `llm.keyCommand` (см. key.resolveLlmKey). Дефолт —
   * process.env; тесты подсовывают свой env, не трогая реальный.
   */
  env?: NodeJS.ProcessEnv;
  /**
   * Полная подмена LLM-транспорта для ВСЕХ профилей (fake gateway в тестах;
   * сеть запрещена). В бою НЕ задаётся: транспорт выводится НА ЗАПРОС из
   * резолвнутого профиля (review M1) через `transports`.
   */
  llmFetch?: LlmFetch;
  /**
   * Фабрика транспортов по TLS-опциям профиля (ca/insecure живут в профиле!).
   * Дефолт — makeLlmTransportFactory (кэш транспортов, warning «TLS
   * verification DISABLED» на первое использование хоста); тесты инжектируют
   * шпиона, чтобы пиновать per-profile resolution без живого https.
   */
  transports?: LlmTransportFactory;
  /**
   * Корень библиотеки (план 5): `index.json` + копии <projectSlug>/… .
   * Дефолт — `<home>/library`, то есть %LOCALAPPDATA%/speed-read/library;
   * тесты инжектируют tmp-каталог, не трогая реальный.
   */
  libraryDir?: string;
}

export interface RecentEntry {
  path: string;
  mtimeMs: number;
  lastOpened: number;
}

/** Сколько записей хранит `/api/recent` — spec §2.2 «последние 20». */
export const RECENT_LIMIT = 20;

/** Код ошибки validateDocPath → HTTP-статус (spec §2.2: 404 — нет файла, иначе 400). */
export function statusForDocError(code: DocPathError): 400 | 404 {
  return code === 'missing' ? 404 : 400;
}

/**
 * C-1: CSP для всех отдаваемых файлов. Инлайные стили — своими компонентами.
 * Polish task 2: default-deny (всё, не перечисленное здесь, запрещено);
 * font-src 'self' — self-host шрифтов по spec §10 (завязан вперёд: woff2
 * приедут следующим пластом), img-src data: — инлайн-SVG иконки UI.
 */
export const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'";

/**
 * I-1: allowlist Host. Порт берётся ФАКТИЧЕСКИЙ (daemon слушает listen(0)),
 * поэтому совпасть может только та же origin, на которой сидит читалка.
 * `server.address()` === null — сервер ещё не слушает, сравнивать порт не с
 * чем; запрос без accept()'а физически невозможен (route() дёргают только из
 * 'request'), поэтому проверка пропускается, а не ослабляется.
 */
export function hostAllowed(host: string | undefined, server: http.Server): boolean {
  const addr = server.address();
  if (addr === null || typeof addr === 'string') return true;
  return host === `127.0.0.1:${addr.port}` || host === `localhost:${addr.port}`;
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  // self-host шрифтов (spec §10, task 1): без явного типа уедут octet-stream,
  // а с nosniff браузер их запретит — сразу правильные MIME.
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

export function makeServer({
  home,
  webRoot,
  docFs = fs,
  readFs = defaultReadFs,
  env = process.env,
  llmFetch,
  transports,
  libraryDir,
}: ServerOptions): http.Server {
  const recent = readRecent(home);
  // M1: транспорт — на запрос из профиля. Явный llmFetch (тесты) — полный
  // override для всех профилей; иначе — фабрика с кэшем по TLS-опциям.
  const llmFetchFor: (profile: ProfileTlsSpec) => LlmFetch =
    llmFetch !== undefined ? () => llmFetch : (transports ?? makeLlmTransportFactory());
  const adapt: AdaptCtx = {
    home,
    env,
    llmFetchFor,
    jobs: new Map(),
    byId: new Map(),
    seq: 0,
    modelListCache: new Map(),
  };
  const library = makeLibraryCtx(libraryDir ?? path.join(home, 'library'));

  const server = http.createServer((req, res) => {
    // Последний рубеж: плохой запрос не должен ронять демон (uncaughtException
    // = закрытая вкладка у пользователя). Если и аварийный ответ не лезет в
    // сокет — сокет рвём, процесс живёт.
    try {
      // I-1: чужой Host — это DNS-rebinding, дальше не идём НИКУДА (ни /api,
      // ни статистику): 403 до всякой маршрутизации.
      if (!hostAllowed(req.headers.host, server)) {
        sendJson(res, 403, { error: 'host' });
        return;
      }
      route(req, res, home, webRoot, recent, docFs, readFs, adapt, library);
    } catch (err) {
      try {
        if (res.headersSent) res.destroy();
        else sendJson(res, 500, { error: 'internal', detail: String(err) });
      } catch {
        try {
          res.destroy();
        } catch {
          /* сокет уже мёртв */
        }
      }
    }
  });

  return server;
}

function route(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  home: string,
  webRoot: string,
  recent: RecentEntry[],
  docFs: DocFs,
  readFs: DocReadFs,
  adapt: AdaptCtx,
  library: LibraryCtx,
): void {
  let url: URL;
  try {
    url = new URL(req.url ?? '/', `http://${LOOPBACK_HOST}`);
  } catch {
    sendJson(res, 400, { error: 'bad_path' }); // request-target, который не путь ('//%zz')
    return;
  }

  // polish task 13: хвостовые слеши на /health|/api* — НЕ новые маршруты и не
  // SPA: режем их до сопоставления, иначе /health/ отдавал index.html 200
  // туда, где клиент ждёт JSON. Статика (в т.ч. SPA-роуты со слешем) — как была.
  const apiPath =
    url.pathname === '/health' ||
    url.pathname.startsWith('/health/') ||
    url.pathname === '/api' ||
    url.pathname.startsWith('/api/')
      ? url.pathname.replace(/\/+$/, '') || '/'
      : url.pathname;

  // /api/adapt-text — адаптация по контенту;
  // тело читается асинхронно, обработчик сам отвечает на все исходы.
  if (apiPath === '/api/adapt-text') {
    if (req.method === 'POST') {
      void handleAdaptTextPost(req, res, adapt).catch(() => {
        if (!res.headersSent) sendJson(res, 500, { error: 'internal' });
        else res.destroy();
      });
      return;
    }
    if (req.method === 'GET') {
      handleAdaptTextGet(res, url, adapt);
      return;
    }
    sendJson(res, 405, { error: 'method_not_allowed' });
    return;
  }
  // /api/adapt/models|model — каталог и переключение модели (spec §12.3).
  // Тот же асинхронный контракт, что у adapt-text: GET дёргает gateway, POST
  // читает тело.
  if (apiPath === '/api/adapt/models') {
    if (req.method === 'GET') {
      void handleAdaptModelsGet(res, adapt).catch(() => {
        if (!res.headersSent) sendJson(res, 500, { error: 'internal' });
        else res.destroy();
      });
      return;
    }
    sendJson(res, 405, { error: 'method_not_allowed' });
    return;
  }
  if (apiPath === '/api/adapt/model') {
    if (req.method === 'POST') {
      void handleAdaptModelPost(req, res, adapt).catch(() => {
        if (!res.headersSent) sendJson(res, 500, { error: 'internal' });
        else res.destroy();
      });
      return;
    }
    sendJson(res, 405, { error: 'method_not_allowed' });
    return;
  }
  // /api/library — план 5: GET/POST по списку, DELETE по id. Асинхронные
  // обработчики — те же, что у adapt-endpoint'ов (модель авторизации общая:
  // loopback-бинд + Host-allowlist выше, отдельных токенов у /api/* нет).
  if (apiPath === '/api/library' || apiPath.startsWith('/api/library/')) {
    const idPart = apiPath.slice('/api/library'.length).replace(/^\//, '');
    if (idPart === '') {
      if (req.method === 'GET') {
        handleLibraryGet(res, library);
        return;
      }
      if (req.method === 'POST') {
        void handleLibraryPost(req, res, library).catch(() => {
          if (!res.headersSent) sendJson(res, 500, { error: 'internal' });
          else res.destroy();
        });
        return;
      }
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    if (req.method === 'DELETE') {
      void handleLibraryDelete(res, idPart, library).catch(() => {
        if (!res.headersSent) sendJson(res, 500, { error: 'internal' });
        else res.destroy();
      });
      return;
    }
    sendJson(res, 404, { error: 'not_found' });
    return;
  }
  if (apiPath === '/api/adapted' || apiPath === '/api/adapted/retry') {
    const retry = apiPath === '/api/adapted/retry';
    if (req.method !== (retry ? 'POST' : 'GET')) {
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    handleAdapted(res, home, url.searchParams.get('path') ?? '', docFs, readFs, adapt, retry);
    return;
  }
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'method_not_allowed' });
    return;
  }
  if (apiPath === '/health') {
    sendJson(res, 200, { ok: true, pid: process.pid, version: SERVER_VERSION });
    return;
  }
  if (apiPath === '/api/doc') {
    handleDoc(res, home, recent, url.searchParams.get('path') ?? '', docFs, readFs);
    return;
  }
  if (apiPath === '/api/stat') {
    handleStat(res, home, url.searchParams.get('path') ?? '', docFs);
    return;
  }
  if (apiPath === '/api/recent') {
    sendJson(res, 200, recent);
    return;
  }
  // T234 #5: Голый `/api` — это тоже namespace API, а не SPA-роут: иначе
  // /api отдавал index.html 200 и клиент ловил HTML там, где ждал JSON.
  if (apiPath === '/api' || apiPath.startsWith('/api/')) {
    sendJson(res, 404, { error: 'not_found' });
    return;
  }
  serveStatic(res, webRoot, url.pathname);
}

function handleDoc(
  res: http.ServerResponse,
  home: string,
  recent: RecentEntry[],
  input: string,
  docFs: DocFs,
  readFs: DocReadFs,
): void {
  const v = validateDocPath(input, home, docFs);
  if (!v.ok) {
    sendJson(res, statusForDocError(v.code), { error: v.code });
    return;
  }
  // Task 3: тело читается ПОСЛЕ валидации по descriptor'у (см. readDoc) —
  // окно «валидатор увидел .md, прочитали другое» закрыт: байты фиксируются
  // open()'ом, whitelist перепроверяется на уже открытом файле. Пропасть файл
  // мог только до open — это та же 404 «нет файла».
  const hit = readDoc(v.real, readFs);
  if (!hit.ok) {
    // 413, не 400: размер перепроверен по ФАКТИЧЕСКИ прочитанным байтам
    // (T234 #7) — файл дописали после stat. Остальные коды — как у валидатора.
    sendJson(res, hit.code === 'size' ? 413 : statusForDocError(hit.code), { error: hit.code });
    return;
  }
  const entry: RecentEntry = { path: hit.real, mtimeMs: hit.mtimeMs, lastOpened: Date.now() };
  touchRecent(home, recent, entry);

  sendJson(res, 200, {
    path: hit.real,
    mtimeMs: entry.mtimeMs,
    size: hit.body.byteLength,
    content: hit.body.toString('utf8'),
  });
}

/**
 * GET /api/stat?path= — {mtimeMs,size} БЕЗ контента и БЕЗ записи в recent.json.
 *
 * Читалка опрашивает mtime каждые 5 с (spec §6 «файл изменён»). На /api/doc
 * этот опрос тянул бы до 2 МБ тела и поднимал файл наверх «Недавних» каждые
 * 5 с, пока вкладка открыта (review task-1112 I-1) — поэтому для опроса есть
 * лёгкий маршрут. Проверка пути и маппинг 400/404 — ОБЩИЕ с /api/doc
 * (validateDocPath), чтобы читалка видела те же коды причин.
 */
function handleStat(
  res: http.ServerResponse,
  home: string,
  input: string,
  docFs: DocFs,
): void {
  const v = validateDocPath(input, home, docFs);
  if (!v.ok) {
    sendJson(res, statusForDocError(v.code), { error: v.code });
    return;
  }
  // size уже посчитан валидатором; stat нужен только для mtimeMs. В этом окне
  // файл мог пропасть — та же 404 «нет файла», что у /api/doc.
  try {
    sendJson(res, 200, { mtimeMs: fs.statSync(v.real).mtimeMs, size: v.size });
  } catch {
    sendJson(res, 404, { error: 'missing' });
  }
}

/**
 * Содержимое и mtime одним броском. null — нет файла, это каталог, или не
 * читается: используется ТОЛЬКО статикой webRoot (своё окно риска — свои
 * правила). Для /api/doc — readDoc ниже, чтение по descriptor'у.
 */function readFileWithMtime(p: string): { body: Buffer; mtimeMs: number } | null {
  try {
    const body = fs.readFileSync(p); // для /api/doc размер ≤2 МБ гарантировал validateDocPath
    return { body, mtimeMs: fs.statSync(p).mtimeMs };
  } catch {
    return null;
  }
}

// ── /api/adapted: AI-адаптация (план 4 T3) ──────────────────────────────────

/**
 * Job адаптации. Живёт в памяти сервера; прогресс читается polling'ом того же
 * GET /api/adapted (202 = «адаптируется, сделано done/total»). Результат
 * переживает рестарт демона только через дисковый кэш (ключ = sha1
 * realPath+mtime+model+promptVer для пути, sha1(sha1(content)+model+promptVer)
 * для контента), инвалыдации у кэша нет по построению.
 *
 * Правка файла меняет doc-ключ → job стартует заново, но прогон идёт через
 * per-section кэш (`home/adapt/sections/`, см. adapt.sectionCacheKey): с LLM
 * переадаптируются ТОЛЬКО изменившиеся тела секций, прочие подставляются с
 * диска (инкрементальность, приёмка 2026-11-14, spec §12).
 */
export interface AdaptJob {
  id: string;
  /** Канонический путь исходника; '' — контент-режим (/api/adapt-text). */
  path: string;
  /** mtime файла-исходника; 0 в контент-режиме (файла нет). */
  mtimeMs: number;
  /** Ключ дискового кэша: считается стартером job'а (adaptCacheHash / adaptContentHash). */
  cacheKey: string;
  status: 'adapting' | 'done' | 'error';
  doneSections: number;
  totalSections: number;
  result?: string;
  error?: string;
}

/** Пер-серверное состояние маршрутов /api/adapted|adapt-text (замыкается в makeServer). */
interface AdaptCtx {
  home: string;
  env: NodeJS.ProcessEnv;
  /**
   * Транспорт LLM на ЗАПРОС: вызывается с TLS-опциями резолвнутого профиля
   * (review M1 — никакого единого на сервер/демон).
   */
  llmFetchFor: (profile: ProfileTlsSpec) => LlmFetch;
  jobs: Map<string, AdaptJob>;
  /** job.id → job: поллинг GET /api/adapt-text?job= (в jobs ключ — hash контента). */
  byId: Map<string, AdaptJob>;
  seq: number;
  /**
   * Кэш списка моделей GET /api/adapt/models: `profileId|listUrl` →
   * {models, at} (TTL MODEL_LIST_TTL_MS). Профили могут смотреть в один
   * gateway, а могут — в разные, поэтому ключ — профиль + URL: switch
   * активного профиля не должен отдавать список чужого gateway.
   */
  modelListCache: Map<string, { models: string[]; at: number }>;
}

/**
 * GET /api/adapted?path=<абсолютный> — контракт (для web-воркера):
 *
 *   200 {content: string}                                  — кэш-хит или job done
 *   202 {jobId, status:'adapting', doneSections, totalSections} — job идёт / лениво стартован
 *   500 {error:'adapt_failed', detail: string}             — job в статусе error
 *   503 {error:'no_llm_config'}                            — gateway не настроен
 *   400/404/413 {error: DocPathError|'size'}               — та же валидация, что у /api/doc
 *
 * Side-effect старт: 202 без предварительного POST — отдельного «запуска job»
 * UI не нужен (решение после ревью, plan 4 T3). В recent маршрут НЕ пишет:
 * запись делает /api/doc, иначе каждое голосование polling'ом поднимало бы
 * файл наверх «Недавних».
 */
function handleAdapted(
  res: http.ServerResponse,
  home: string,
  input: string,
  docFs: DocFs,
  readFs: DocReadFs,
  ctx: AdaptCtx,
  retry: boolean,
): void {
  const v = validateDocPath(input, home, docFs);
  if (!v.ok) {
    sendJson(res, statusForDocError(v.code), { error: v.code });
    return;
  }
  const hit = readDoc(v.real, readFs);
  if (!hit.ok) {
    sendJson(res, hit.code === 'size' ? 413 : statusForDocError(hit.code), { error: hit.code });
    return;
  }
  const cfg = loadLlmConfig(home);
  const profile = cfg === null ? null : resolveProfile(cfg, cfg.active);
  if (profile === null) {
    sendJson(res, 503, { error: 'no_llm_config' });
    return;
  }
  // кэш-ключ по активному профилю: switch профиля = другой набор кэшей (spec §12.5).
  const hash = adaptCacheHash(hit.real, hit.mtimeMs, profile.model, profile.id);
  try {
    sendJson(res, 200, { content: fs.readFileSync(adaptCachePath(home, hash), 'utf8') });
    return;
  } catch {
    /* cache miss — ниже job */
  }

  let job = ctx.jobs.get(hash);
  if (job === undefined || (retry && job.status === 'error')) {
    const sections = splitForAdapt(hit.body.toString('utf8'));
    job = {
      id: `adapt-${++ctx.seq}`,
      path: hit.real,
      mtimeMs: hit.mtimeMs,
      cacheKey: hash,
      status: 'adapting',
      doneSections: 0,
      totalSections: sections.length,
    };
    ctx.jobs.set(hash, job);
    if (sections.length === 0) {
      // пустой документ: не на что звать gateway, сразу кэшируем как есть
      job.result = '';
      job.status = 'done';
      writeAdaptCache(home, hash, '');
      sendJson(res, 200, { content: '' });
      return;
    }
    void runAdaptJob(job, sections, profile, ctx);
  }

  if (job.status === 'adapting') {
    sendJson(res, 202, {
      jobId: job.id,
      status: job.status,
      doneSections: job.doneSections,
      totalSections: job.totalSections,
    });
  } else if (job.status === 'done') {
    sendJson(res, 200, { content: job.result ?? '' });
  } else {
    sendJson(res, 500, { error: 'adapt_failed', detail: job.error ?? 'unknown' });
  }
}

/**
 * Фоновый прогон job'а: LLM-ошибки уже схвачены adaptDocument, аварию — сюда.
 * Ключ gateway резолвится ЛЕНИВО, на каждый job (resolveLlmKey): профильный
 * key (literal/env/command), для 'default' — глобальные SR_LLM_KEY/keyCommand;
 * секрет не кэшируется между job'ами и не попадает в текст ошибки (job.error
 * увидит пользователь в 500).
 */
async function runAdaptJob(
  job: AdaptJob,
  sections: AdaptSection[],
  profile: ResolvedProfile,
  ctx: AdaptCtx,
): Promise<void> {
  try {
    let key: string;
    try {
      key = await resolveLlmKey({
        env: ctx.env,
        key: profile.key,
        profileId: profile.id,
        keyCommand: profile.rootKeyCommand,
      });
    } catch (e) {
      const detail =
        e instanceof KeyError
          ? e.message
          : e instanceof Error
            ? e.message
            : String(e);
      // M2: detail уходит в 500/status:error — секреты (в т.ч. из текста
      // упавшей keyCommand) наружу не едут.
      job.error = `не удалось получить ключ (keyCommand): ${sanitizeDetail(detail)}`;
      job.status = 'error';
      return;
    }
    const r = await adaptDocument(
      sections,
      job.path,
      adaptTarget(profile, key),
      // M1: транспорт — из TLS-опций ИМЕННО этого профиля, на каждый job.
      ctx.llmFetchFor(profile),
      (d) => {
        job.doneSections = d;
      },
      // per-section кэш: правка файла трогает только изменённые секции (spec §12).
      // doc-кэш (cacheKey выше по потоку) остаётся первым барьером: полный hit — 200 без работы.
      { useSectionCache: true, cacheDir: sectionCacheDir(ctx.home) },
    );
    if (r.ok) {
      job.result = r.content;
      job.status = 'done';
      // ключ job'а зашит в cacheKey при старте (path- и content-режимы считают
      // его по-разному — пересчёт по job.path здесь был бы неверен для контента)
      writeAdaptCache(ctx.home, job.cacheKey, r.content);
    } else {
      job.error = r.error;
      job.status = 'error';
    }
  } catch (e) {
    job.error = e instanceof Error ? e.message : String(e);
    job.status = 'error';
  }
}

/**
 * ResolvedProfile → цель вызова adaptDocument: копируем только chat-поля,
 * источник ключа (profile.key/rootKeyCommand) дальше не идёт, секрет
 * передаётся явно и живёт до конца джоба.
 */
function adaptTarget(profile: ResolvedProfile, key: string): AdaptLlmTarget {
  return {
    baseUrl: profile.baseUrl,
    model: profile.model,
    key,
    profileId: profile.id,
    style: profile.style,
    chatPath: profile.chatPath,
    auth: profile.auth,
    headers: profile.headers,
    timeoutMs: profile.timeoutMs,
    maxTokens: profile.maxTokens,
  };
}

function writeAdaptCache(home: string, hash: string, content: string): void {
  const file = adaptCachePath(home, hash);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeFileAtomic(file, content); // tmp+rename: читатель не увидит полутралый markdown
  } catch {
    // кэш — best-effort: результат живёт в job'е до конца жизни демона,
    // недоступный state-каталог не должен топить адаптацию в 500.
  }
}

// ── /api/adapt-text: адаптация по контенту (орка-customEditor) ───────────────

/**
 * POST /api/adapt-text, тело {"content": "<markdown>"} — для редактора,
 * который НЕ знает путь файла (customEditor вкладка Орки). Того же job-моделя,
 * что /api/adapted (память сервера, doneSections/totalSections, ленивый старт),
 * но ключ дискового кэша — по содержимому: sha1(sha1(content)+model+p<V>),
 * см. adaptContentHash. Контент НЕ пишется на диск ни в каком виде, кроме
 * кэша адаптированного результата (тот же adapt/ каталог).
 *
 * Контракт:
 *   200 {content}                       — кэш-хит (job не создаётся) или done-job
 *   202 {jobId, done, total}            — job стартован / уже идёт (повторный
 *                                         POST того же контента → тот же jobId;
 *                                         error-job перезапускается: POST —
 *                                         явное действие пользователя)
 *   400 {error:'bad_body'}              — не JSON / нет строкового content
 *   413 {error:'size'}                  — тело > MAX_DOC_BYTES (2 МБ), как у /api/doc
 *   503 {error:'no_llm_config'}         — gateway не настроен
 *
 * Guards: loopback-бинд и Host-allowlist — глобальные в makeServer, POST
 * покрыт ими же; отдельного CSRF-токена нет по той же threat-модели, что у
 * остальных маршрутов (см. шапку файла).
 */
async function handleAdaptTextPost(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: AdaptCtx,
): Promise<void> {
  const body = await readCappedBody(req, MAX_DOC_BYTES);
  if (!body.ok) {
    sendJson(res, body.code === 'size' ? 413 : 400, { error: body.code });
    return;
  }
  let content: string;
  try {
    const parsed: unknown = JSON.parse(body.buf.toString('utf8'));
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof (parsed as { content?: unknown }).content !== 'string'
    ) {
      throw new Error('content must be a string');
    }
    content = (parsed as { content: string }).content;
  } catch {
    sendJson(res, 400, { error: 'bad_body' });
    return;
  }
  const cfg = loadLlmConfig(ctx.home);
  const profile = cfg === null ? null : resolveProfile(cfg, cfg.active);
  if (profile === null) {
    sendJson(res, 503, { error: 'no_llm_config' });
    return;
  }
  const hash = adaptContentHash(content, profile.model, profile.id);
  try {
    sendJson(res, 200, { content: fs.readFileSync(adaptCachePath(ctx.home, hash), 'utf8') });
    return;
  } catch {
    /* cache miss — ниже job */
  }

  let job = ctx.jobs.get(hash);
  if (job !== undefined && job.status === 'error') job = undefined; // retry по POST
  if (job === undefined) {
    const sections = splitForAdapt(content);
    job = {
      id: `text-${++ctx.seq}`,
      path: '',
      mtimeMs: 0,
      cacheKey: hash,
      status: 'adapting',
      doneSections: 0,
      totalSections: sections.length,
    };
    ctx.jobs.set(hash, job);
    ctx.byId.set(job.id, job);
    if (sections.length === 0) {
      // пустой контент: не на что звать gateway, сразу кэшируем как есть
      job.result = '';
      job.status = 'done';
      writeAdaptCache(ctx.home, hash, '');
      sendJson(res, 200, { content: '' });
      return;
    }
    void runAdaptJob(job, sections, profile, ctx);
  }

  if (job.status === 'adapting') {
    sendJson(res, 202, { jobId: job.id, done: job.doneSections, total: job.totalSections });
  } else {
    sendJson(res, 200, { content: job.result ?? '' });
  }
}

/**
 * GET /api/adapt-text?job=<id> — поллинг job'а из POST:
 *   200 {status:'adapting', done, total} | {status:'ready', content}
 *       | {status:'error', detail}
 *   404 {error:'unknown_job'} — job нет (рестарт демона, чужой id); клиенту
 *       тогда нужен повторный POST (кэш, если успел записаться, отдаст 200).
 * Ошибочный job отвечает 200 с status:'error' (не 5xx): polling-контракт,
 * статус читается из тела, как в остальных ветках.
 */
function handleAdaptTextGet(
  res: http.ServerResponse,
  url: URL,
  ctx: AdaptCtx,
): void {
  const job = ctx.byId.get(url.searchParams.get('job') ?? '');
  if (job === undefined) {
    sendJson(res, 404, { error: 'unknown_job' });
    return;
  }
  if (job.status === 'adapting') {
    sendJson(res, 200, { status: 'adapting', done: job.doneSections, total: job.totalSections });
  } else if (job.status === 'done') {
    sendJson(res, 200, { status: 'ready', content: job.result ?? '' });
  } else {
    sendJson(res, 200, { status: 'error', detail: job.error ?? 'unknown' });
  }
}

// ── /api/adapt/models + /api/adapt/model: каталог и переключение модели (spec §12.3) ──

// hostOf — общий sanitizer из sanitize.ts (МАСКИРОВАНИЕ витрины + M2 detail'ы).

/**
 * GET /api/adapt/models — профильный каталог (spec §12.3):
 *   200 {profiles: [{id,name?,style,host,model,listPathAvailable}],
 *        active: string, models: string[] | null, current: string}
 * Модельный список проксируется ТОЛЬКО активного профиля (listPath активного
 * профиля null/недоступен → models:null, gateway не дёргается); profiles —
 * витрина для UI-селектора профиля. current — model активного профиля,
 * всегда свежая (config перечитывается на каждый запрос).
 *   502 {error:'gateway', detail}  — timeout/сеть/HTTP/bad-shape
 *   503 {error:'no_llm_config'}    — gateway не настроен
 * Список кэшируется в памяти на MODEL_LIST_TTL_MS (ключ profileId|url).
 * МАСКИРОВАНИЕ: baseUrl отдаётся хостом (без scheme-шума и пути), а name —
 * человекочитаемое поле из конфига; ключи/headers в ответ НЕ попадают никогда
 * (tests в models.test.ts держат контракт).
 */
async function handleAdaptModelsGet(res: http.ServerResponse, ctx: AdaptCtx): Promise<void> {
  const cfg = loadLlmConfig(ctx.home);
  if (cfg === null) {
    sendJson(res, 503, { error: 'no_llm_config' });
    return;
  }
  const active = resolveProfile(cfg, cfg.active);
  if (active === null) {
    sendJson(res, 503, { error: 'no_llm_config' });
    return;
  }
  const profiles = cfg.profiles.map((p) => ({
    id: p.id,
    ...(p.name !== undefined ? { name: p.name } : {}),
    style: p.style,
    // МАСКИРОВАНИЕ: только хост — путь baseUrl может содержать секреты
    // (например,/token-префикс в gateway URL), наружу он не едет.
    host: hostOf(p.baseUrl),
    model: p.model,
    // null — «список недоступен»; строка — путь (дефолт стилевой, см. config).
    listPathAvailable: resolveProfile(cfg, p.id)?.listPath !== null,
  }));
  if (active.listPath === null) {
    sendJson(res, 200, { profiles, active: active.id, models: null, current: active.model });
    return;
  }
  const cacheKey = `${active.id}|${joinUrl(active.baseUrl, active.listPath)}`;
  const hit = ctx.modelListCache.get(cacheKey);
  if (hit !== undefined && Date.now() - hit.at < MODEL_LIST_TTL_MS) {
    sendJson(res, 200, { profiles, active: active.id, models: hit.models, current: active.model });
    return;
  }
  // Ключ — та же логика, что у jobs (profile.key → для 'default' SR_LLM_KEY/
  // keyCommand → ''). Ошибку резолвера несу в 502: для пользователя это
  // «gateway недоступен».
  let key: string;
  try {
    key = await resolveLlmKey({
      env: ctx.env,
      key: active.key,
      profileId: active.id,
      keyCommand: active.rootKeyCommand,
    });
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    sendJson(res, 502, { error: 'gateway', detail: `не удалось получить ключ: ${sanitizeDetail(detail)}` });
    return;
  }
  const r: ModelListResult = await fetchModelList({
    profile: {
      baseUrl: active.baseUrl,
      listPath: active.listPath,
      auth: active.auth,
      headers: active.headers,
      style: active.style,
    },
    key,
    // M1: транспорт — TLS-опции активного профиля, на этот запрос.
    llmFetch: ctx.llmFetchFor(active),
  });
  if (!r.ok) {
    sendJson(res, 502, { error: 'gateway', detail: r.detail });
    return;
  }
  ctx.modelListCache.set(cacheKey, { models: r.models, at: Date.now() });
  sendJson(res, 200, { profiles, active: active.id, models: r.models, current: active.model });
}

/**
 * POST /api/adapt/model, тело {"model": "<id>", "profile"?: "<id>"} —
 * переключение модели без рестарта демона:
 *   200 {ok:true, model}            — записано в config.json (tmp+rename)
 *   400 {error:'bad_body'}          — не JSON / тело не объект / profile не строка
 *   400 {error:'bad_model'}         — см. models.validateModelId
 *   404 {error:'unknown_profile'}   — profile не найден в конфиге
 *   500 {error:'config'}            — config.json битый: файл НЕ трогается
 * profile не указан — правится АКТИВНЫЙ профиль. Со сверкой со списком gateway
 * НЕ проверяем: пользователь вправе вписать свою модель (spec §12.3).
 * Применяется без рестарта: job перечитывает config на каждый старт
 * (handleAdapted/handleAdaptTextPost → loadLlmConfig).
 */
async function handleAdaptModelPost(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: AdaptCtx,
): Promise<void> {
  const body = await readCappedBody(req, 64 * 1024); // id модели ≤120 — тело заведомо маленькое
  if (!body.ok) {
    sendJson(res, body.code === 'size' ? 413 : 400, { error: body.code });
    return;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(body.buf.toString('utf8'));
  } catch {
    sendJson(res, 400, { error: 'bad_body' });
    return;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    sendJson(res, 400, { error: 'bad_body' });
    return;
  }
  const r = raw as Record<string, unknown>;
  const model = validateModelId(r.model);
  if (model === null) {
    sendJson(res, 400, { error: 'bad_model' });
    return;
  }
  // профиль: явный из тела или активный; profile должен существовать (404).
  const cfg = loadLlmConfig(ctx.home);
  if (cfg === null) {
    sendJson(res, 500, { error: 'config' }); // нет/битый конфиг: нечего править, файл не трогаем
    return;
  }
  let profileId: string;
  if (r.profile === undefined) {
    profileId = cfg.active;
  } else {
    if (typeof r.profile !== 'string') {
      sendJson(res, 400, { error: 'bad_body' });
      return;
    }
    profileId = r.profile;
    if (!cfg.profiles.some((p) => p.id === profileId)) {
      sendJson(res, 404, { error: 'unknown_profile' });
      return;
    }
  }
  const file = configFilePath(ctx.home);
  let current: string;
  try {
    current = fs.readFileSync(file, 'utf8');
  } catch {
    sendJson(res, 500, { error: 'config' }); // нет файла нечего мержить: правка модели — не «создать конфиг с нуля»
    return;
  }
  const patched = applyModelPatch(current, profileId, model);
  if (patched === null) {
    sendJson(res, 500, { error: 'config' }); // битый json / нет объекта llm — ничего не трогаем
    return;
  }
  try {
    writeFileAtomic(file, patched); // tmp+rename: loadLlmConfig никогда не увидит полутралый файл
  } catch {
    sendJson(res, 500, { error: 'config' });
    return;
  }
  sendJson(res, 200, { ok: true, model });
}

type BodyRead = { ok: true; buf: Buffer } | { ok: false; code: 'size' | 'bad_body' };

/**
 * Прочитать тело запроса с жёстким лимитом: счёт по байтам ПРИЁМА (тело
 * сбрасывается на первом же чанке, переступившем лимит, а не постфактум),
 * оборванный поток — bad_body, не 500.
 */
async function readCappedBody(req: http.IncomingMessage, limit: number): Promise<BodyRead> {
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of req) {
      const buf = chunk as Buffer;
      total += buf.byteLength;
      if (total > limit) return { ok: false, code: 'size' };
      chunks.push(buf);
    }
  } catch {
    return { ok: false, code: 'bad_body' };
  }
  return { ok: true, buf: Buffer.concat(chunks) };
}

// ── /api/library: библиотека для быстрого чтения (план 5, inbox) ────────────

/**
 * GET /api/library → 200 {items: LibraryItem[]} — newest first. Побитый
 * index.json НЕ роняет маршрут и НЕ уезжает в 500: пустой/очищенный список
 * с warning в stderr (см. library.readIndex).
 */
function handleLibraryGet(res: http.ServerResponse, ctx: LibraryCtx): void {
  sendJson(res, 200, { items: listLibrary(ctx) });
}

/**
 * POST /api/library, тело {"sourcePath": "<абс>", "title"?, "kind"?, "project"?, "adapt"?}:
 *   201 {item}                        — копия записана, индекс обновлён
 *   400 {error:'bad_body'}            — не JSON / sourcePath не строка
 *   400 {error:'bad_source', detail}  — не абсолют / нет файла / не .md|.txt /
 *                                       пустой / внутри самой библиотеки /
 *                                       неизвестный kind / adapt не boolean
 *   413 {error:'too_large', detail}   — > 2 MiB
 * Мутация (чтение индекса → запись копии → запись индекса) идёт внутри
 * enqueueLibrary: параллельные процессы берут блокировку на весь цикл изменения индекса.
 */
async function handleLibraryPost(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: LibraryCtx,
): Promise<void> {
  const body = await readCappedBody(req, 64 * 1024); // путь + пара строк метаданных
  if (!body.ok) {
    sendJson(res, body.code === 'size' ? 413 : 400, { error: body.code });
    return;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(body.buf.toString('utf8'));
  } catch {
    sendJson(res, 400, { error: 'bad_body' });
    return;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    sendJson(res, 400, { error: 'bad_body' });
    return;
  }
  const r = raw as Record<string, unknown>;
  if (typeof r.sourcePath !== 'string' || r.sourcePath === '') {
    sendJson(res, 400, { error: 'bad_body' });
    return;
  }
  const add: AddRequest = { sourcePath: r.sourcePath };
  for (const key of ['title', 'kind', 'project', 'sourceId'] as const) {
    const value = r[key];
    if (value !== undefined && typeof value !== 'string') {
      sendJson(res, 400, { error: 'bad_body' });
      return;
    }
    if (typeof value === 'string') add[key] = value;
  }
  // adapt — редизайн 5.1 §1: необязательный boolean; не-boolean (null/строка/
  // число…) — bad_source с detail, та же строгость, что у kind в addToLibrary.
  if ('adapt' in r && r.adapt !== undefined && typeof r.adapt !== 'boolean') {
    sendJson(res, 400, { error: 'bad_source', detail: 'adapt должен быть true или false' });
    return;
  }
  if (typeof r.adapt === 'boolean') add.adapt = r.adapt;
  const result = await enqueueLibrary(ctx, () => addToLibrary(ctx, add));
  if (!result.ok) {
    sendJson(res, result.code === 'too_large' ? 413 : 400, {
      error: result.code,
      detail: result.detail,
    });
    return;
  }
  sendJson(res, 201, { item: result.item });
}

/**
 * DELETE /api/library/<id> → 200 {ok:true} (запись + файл-копия) |
 * 404 {error:'not_found'}. Та же сериализация, что у POST.
 */
async function handleLibraryDelete(
  res: http.ServerResponse,
  id: string,
  ctx: LibraryCtx,
): Promise<void> {
  let target: string;
  try {
    target = decodeURIComponent(id);
  } catch {
    sendJson(res, 404, { error: 'not_found' }); // битая процент-кодировка — это не id
    return;
  }
  const removed = await enqueueLibrary(ctx, () => deleteFromLibrary(ctx, target));
  sendJson(res, removed ? 200 : 404, removed ? { ok: true } : { error: 'not_found' });
}

// ── /api/doc: чтение по file descriptor (polish task 3, TOCTOU) ─────────────

/**
 * Срез `node:fs`, нужный fd-чтению. Инжектируется целиком — тест может
 * сымитировать «путь переехал на symlink между validate и открытием» без
 * symlink-привилегий Windows.
 */
export interface DocReadFs {
  /** flags обязателен: readDoc всегда открывает на чтение ('r'); опциональный
   *  тип ломал бы `{ ...fs }`-моки — настоящий fs.openSync не принимает undefined. */
  openSync(path: string, flags: string): number;
  fstatSync(fd: number): { isFile(): boolean; size: number; mtimeMs: number };
  readSync(fd: number, buf: Buffer, offset: number, length: number, position: null): number;
  /** fd-pinned канон на POSIX: readlink `/proc/self/fd/<n>` — путь, который
   *  ядро держит привязанным к КОНКРЕТНОМУ открытому descriptor'у. Вне POSIX
   *  (и без /proc) бросает — canonicalFromFd откатывается на канон по пути. */
  readlinkSync(path: string): string;
  /** Принимает ТОЛЬКО путь. realpathSync(число) — это НЕ realpath descriptor'а
   *  (проверено по исходникам Node 22): число коэрцируется в относительный
   *  путь `<cwd>/7`, `.native(число)` бросает TypeError. Тип не даёт передать
   *  fd, чтобы «число как путь» не воскресло. `.native` — тот же realpath, но
   *  через GetFinalPathNameByHandle (win32). */
  realpathSync: ((p: string) => string) & { native?: (p: string) => string };
  closeSync(fd: number): void;
}

export type DocReadResult =
  | { ok: true; real: string; body: Buffer; mtimeMs: number }
  | { ok: false; code: 'missing' | 'symlink' | 'size' };

/**
 * Боевой fs для fd-чтения. Числовой fd в realpathSync НЕ передаётся никогда:
 * fd-перегрузки у node нет ни на одной платформе (см. DocReadFs), fd-pinned
 * канон — это readlink `/proc/self/fd/<n>`.
 */
const defaultReadFs: DocReadFs = {
  openSync: (p, flags) => fs.openSync(p, flags),
  fstatSync: (fd) => fs.fstatSync(fd),
  readSync: (fd, buf, offset, length, position) => fs.readSync(fd, buf, offset, length, position),
  readlinkSync: (p) => fs.readlinkSync(p),
  closeSync: (fd) => fs.closeSync(fd),
  realpathSync: Object.assign((p: string) => fs.realpathSync(p), {
    native:
      typeof fs.realpathSync.native === 'function'
        ? (p: string) => fs.realpathSync.native(p)
        : undefined,
  }),
};

/**
 * Прочитать документ, НИ РАЗУ не читая содержимое по пути:
 *   open → fstat (isFile, size ≤ 2 МБ) → read (≤ 2 МБ+1) → канон (см.
 *   canonicalFromFd) → повторный whitelist расширений → отдать; descriptor
 *   закрыт на КАЖДОМ исходе.
 * Байты фиксируются открытием: свап пути на symlink после open уже не подменит
 * содержимое, а whitelist на каноническом имени ловит свап в окне validate→open
 * (старый `validate(path) → readFileSync(path)` закрывал глаз на оба окна).
 */
export function readDoc(p: string, fsys: DocReadFs = defaultReadFs): DocReadResult {
  let fd: number | undefined;
  try {
    fd = fsys.openSync(p, 'r');
    const st = fsys.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'missing' }; // каталог/fifo
    if (st.size > MAX_DOC_BYTES) return { ok: false, code: 'size' };
    // Читаем до EOF, но не больше лимита+1: fstat мог пообещать меньше, чем
    // файл дописали (T234 #7). Размер по ФАКТИЧЕСКИМ байтам, не по stat.
    const chunks: Buffer[] = [];
    const scratch = Buffer.alloc(64 * 1024);
    let total = 0;
    for (;;) {
      const want = Math.min(scratch.byteLength, MAX_DOC_BYTES + 1 - total);
      const n = fsys.readSync(fd, scratch, 0, want, null);
      if (n <= 0) break; // EOF
      total += n;
      if (total > MAX_DOC_BYTES) return { ok: false, code: 'size' };
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    const real = canonicalFromFd(fd, p, fsys);
    if (!DOC_EXT_WHITELIST.includes(path.extname(real).toLowerCase())) {
      return { ok: false, code: 'symlink' }; // real-имя больше не документ
    }
    return { ok: true, real, body: Buffer.concat(chunks), mtimeMs: st.mtimeMs };
  } catch {
    return { ok: false, code: 'missing' }; // пропал/неоткрываем между validate и open
  } finally {
    if (fd !== undefined) {
      try {
        fsys.closeSync(fd);
      } catch {
        /* уже закрыт ядром */
      }
    }
  }
}

/**
 * Канонический путь ОТКРЫТОГО файла для whitelist-перепроверки.
 *
 * Честный fd-pinned канон существует только на POSIX, и это НЕ realpathSync(fd):
 * по исходникам Node 22 вызов с числом не работает ни на одной платформе
 * (коэрция в относительный путь `<cwd>/7`, `.native(fd)` — TypeError), а
 * «успех» на файле `<cwd>/7.md` проверил бы whitelist чужого файла. Поэтому:
 *
 * 1. POSIX: `readlink /proc/self/fd/<fd>` — ссылку резолвит ядро именно для
 *    нашего descriptor'а, свернуть её на чужой путь нельзя. Не-абсолютный
 *    результат или с суффиксом ' (deleted)' (файл удалили во время чтения)
 *    каноном не считается — ниже общий фолбейк.
 * 2. win32 / фолбейк: realpath по ПУТИ-аргументу (строка; числовой fd сюда не
 *    доходит никогда). Это path-fallback: TOCTOU-окно validate→open закрывает
 *    повторный whitelist по канону, байты зафиксированы open()-ом, но остаточный
 *    ABA-риск (путь → чужой файл → обратно до канонизации) осознан: threat
 *    model — локальный пользователь с правами чтения тех же файлов. Тот же
 *    .native-выбор, что в security.ts (M-A: канон регистра/тома на win32).
 */
function canonicalFromFd(fd: number, openedPath: string, fsys: DocReadFs): string {
  try {
    const target = fsys.readlinkSync(`/proc/self/fd/${fd}`);
    if (path.isAbsolute(target) && !target.endsWith(' (deleted)')) return target;
  } catch {
    /* нет /proc (win32) или ядро не даёт ссылку — фолбейк по пути ниже */
  }
  const native = typeof fsys.realpathSync.native === 'function' ? fsys.realpathSync.native : null;
  return native ? native(openedPath) : fsys.realpathSync(openedPath);
}

// ── recent store (spec §5: recent.json рядом с state-файлом) ────────────────

function recentFile(home: string): string {
  return path.join(home, 'recent.json');
}

/**
 * Прочитать recent.json: тот же парсер и тот же лимит, что у /api/recent.
 * Экспортирован для `sr --list` (polish task 4): CLI читает файл напрямую,
 * без поднятия демона. Битый/отсутствующий json — пустой список, не ошибка.
 */
export function readRecent(home: string): RecentEntry[] {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(recentFile(home), 'utf8'));
    if (!Array.isArray(raw)) return [];
    return raw.filter(isRecentEntry).slice(0, RECENT_LIMIT);
  } catch {
    return []; // missing file, unreadable dir, broken json
  }
}

function isRecentEntry(e: unknown): e is RecentEntry {
  if (typeof e !== 'object' || e === null) return false;
  const r = e as Record<string, unknown>;
  return (
    typeof r.path === 'string' &&
    path.isAbsolute(r.path) &&
    typeof r.mtimeMs === 'number' &&
    Number.isFinite(r.mtimeMs) &&
    typeof r.lastOpened === 'number' &&
    Number.isFinite(r.lastOpened)
  );
}

/** Newest first, deduped by path, capped at RECENT_LIMIT. Best-effort persist. */
function touchRecent(home: string, recent: RecentEntry[], entry: RecentEntry): void {
  const same = (e: RecentEntry): boolean => samePath(e.path, entry.path);
  const i = recent.findIndex(same);
  if (i >= 0) recent.splice(i, 1);
  recent.unshift(entry);
  if (recent.length > RECENT_LIMIT) recent.length = RECENT_LIMIT;
  try {
    fs.mkdirSync(home, { recursive: true });
    writeFileAtomic(recentFile(home), JSON.stringify(recent));
  } catch {
    // recents are best-effort: a read-only state dir must not break reading a document
  }
}

function samePath(a: string, b: string): boolean {
  const x = path.resolve(a);
  const y = path.resolve(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

// ── static (traversal guard + index fallback) ───────────────────────────────

function serveStatic(res: http.ServerResponse, webRoot: string, pathname: string): void {
  const abs = resolveInside(webRoot, pathname);
  const found = abs === null ? null : pickStatic(webRoot, abs);
  if (found === null) {
    sendJson(res, 404, { error: 'not_found' });
    return;
  }
  sendFile(res, found.file, found.body, pathname);
}

/**
 * Файл для отдачи: ровно тот, что запросили, а если его нет и расширение
 * отсутствует — index.html (SPA живёт на `#/`, но глубокую ссылку тоже надо
 * отдать приложением). Возвращаем ИМЯ отдаваемого файла: content-type берётся
 * из него, иначе на fallback уехал бы octet-stream вместо text/html.
 */
function pickStatic(webRoot: string, abs: string): { file: string; body: Buffer } | null {
  const direct = readFileWithMtime(abs);
  if (direct !== null) return { file: abs, body: direct.body };
  if (path.extname(abs) === '') {
    const index = path.resolve(webRoot, 'index.html');
    const viaIndex = readFileWithMtime(index);
    if (viaIndex !== null) return { file: index, body: viaIndex.body };
  }
  return null;
}

/** Decode and resolve `pathname` inside `webRoot`; null when it escapes or is malformed. */
function resolveInside(webRoot: string, pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null; // битая процент-кодировка (`%zz`) — это не путь, который можно отдать
  }
  const root = path.resolve(webRoot);
  const abs = path.resolve(root, `.${decoded}`);
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  return abs;
}

function sendFile(res: http.ServerResponse, abs: string, body: Buffer, pathname: string): void {
  res.writeHead(200, {
    'content-type': CONTENT_TYPES[path.extname(abs).toLowerCase()] ?? 'application/octet-stream',
    'content-length': body.byteLength,
    'content-security-policy': CSP,
    // polish task 2: не даём браузеру «понюхать» octet-stream и угадать исполняемый тип
    'x-content-type-options': 'nosniff',
    'cache-control': cacheControlFor(pathname),
  });
  res.end(body);
}

/**
 * Кэш по URL запроса (polish task 2): `/assets/*` — имена с content-хэшем от
 * vite, содержимое неотличимо от прежнего ни при каких правках → immutable на
 * год; всё остальное (index.html и его SPA-fallback, favicon) — no-cache:
 * переустановить приложение не должно ждать протухания кэша.
 */
function cacheControlFor(pathname: string): string {
  return pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    // fix-review: тот же nosniff, что у статики, — JSON не должен «понюхаться»
    // браузером как другой тип (CSP не нужна: тело не HTML-документ).
    'x-content-type-options': 'nosniff',
  });
  res.end(text);
}
