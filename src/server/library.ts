import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import lockfile from 'proper-lockfile';
import { writeFileAtomic } from './atomic.ts';

/**
 * Библиотека для быстрого чтения (план 5, inbox) — хранилище ответов агентов
 * и спек поверх HTTP-сервера. Модуль держит ТОЛЬКО логику хранилища:
 * реестр `index.json` + копии файлов; HTTP-обработчики живут в app.ts
 * (тот же порядок, что у adapt.ts / app.ts).
 *
 * Формат записей библиотеки:
 *  - корень: `%LOCALAPPDATA%/speed-read/library/` (в тестах инжектируется
 *    baseDir через ServerOptions.libraryDir);
 *  - запись: {id, title, kind: answer|spec|doc, project, path, addedAt, adapt};
 *    adapt (редизайн 5.1 §1) — true = читать через пайплайн, false = «как есть»;
 *    легаси-записи без поля мигрируются как true на чтении, файл не переписывается
 *    до первой мутации;
 *    id — 8 hex из crypto.randomUUID();
 *  - копия источника: <projectSlug>/<YYYY-MM-DDTHH-MM>-<titleSlug>-<id8>.md —
 *    КОПИЯ, источник не перемещается;
 *  - index.json — всегда через writeFileAtomic; побитый json не роняет
 *    сервер: stderr-warning и пустой список;
 *  - очередь и файловая блокировка защищают индекс при конкурентных записях.
 *
 * slugify: lowercase, кириллица — транслитом таблицей ниже, всё, что не
 * [a-z0-9_-], сворачивается в «-» (повторы в один дефис), края режутся;
 * пустой результат — фолбейк вызывающей стороны (title → 'doc').
 */

/** Те же 2 МиБ, что у /api/doc (MAX_DOC_BYTES) — библиотека не larger-than-life. */
export const LIBRARY_MAX_BYTES = 2_097_152;

/** kind влияет только на иконку/фильтр UI (answer 💬, spec 📐, doc 📄). */
export const LIBRARY_KINDS = ['answer', 'spec', 'doc'] as const;
export type LibraryKind = (typeof LIBRARY_KINDS)[number];

export interface LibraryItem {
  id: string;
  title: string;
  kind: LibraryKind;
  project: string;
  /** абсолютный путь копии внутри baseDir */
  path: string;
  /** ISO timestamp добавления */
  addedAt: string;
  /**
   * Редизайн 5.1 §1: true — при открытии гнать через пайплайн адаптации;
   * false — агент уже адаптировал, читать как есть. Default true; старые
   * записи index.json без поля мигрируются на чтении (readIndex).
   */
  adapt: boolean;
  sourceId?: string;
}

/** Пер-серверное состояние библиотеки: корень + хвост chain'а мутаций. */
export interface LibraryCtx {
  baseDir: string;
  queue: Promise<unknown>;
}

export function makeLibraryCtx(baseDir: string): LibraryCtx {
  return { baseDir, queue: Promise.resolve() };
}

/**
 * Сериализовать мутацию индекса за уже стоящими в очереди (last-write-wins
 * внутри своей позиции chain'а). Ошибка одной мутации не рвёт очередь.
 */
export function enqueueLibrary<T>(ctx: LibraryCtx, fn: () => T): Promise<T> {
  const result = ctx.queue.then(async () => {
    fs.mkdirSync(ctx.baseDir, { recursive: true });
    const release = await lockfile.lock(ctx.baseDir, {
      lockfilePath: path.join(ctx.baseDir, 'index.lock'),
      retries: { retries: 100, minTimeout: 25, maxTimeout: 125 },
    });
    try {
      return await fn();
    } finally {
      await release();
    }
  });
  ctx.queue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

const TRANSLIT: Readonly<Record<string, string>> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'zh', з: 'z',
  и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
  с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch',
  ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

/**
 * Слаг для имён файлов/каталогов: lowercase → транслит кириллицы → всё вне
 * [a-z0-9_-] в «-» (повторы сворачиваются), ведущие/хвостовые «-» режутся.
 * '' на входе или «сплошь мусор» — '' (фолбейк выбирает вызывающая сторона).
 */
export function slugify(input: string): string {
  let out = '';
  for (const ch of input.toLowerCase()) {
    const mapped = TRANSLIT[ch] ?? ch;
    for (const c of mapped) {
      if (c !== '-' && /[a-z0-9_]/.test(c)) {
        out += c;
        continue;
      }
      // «-» и любой посторонний символ — один и тот же разделитель: не в
      // начало, без повторов; хвост срезается финальным trim ниже.
      if (out !== '' && !out.endsWith('-')) out += '-';
    }
  }
  return out.replace(/-+$/, '');
}

/**
 * title по умолчанию: первый «# »-заголовок файла, иначе basename без
 * расширения (спека §3; пустой title → 'doc' решает slugify-фолбейк).
 */
export function defaultTitle(content: string, sourcePath: string): string {
  for (const line of content.split(/\r?\n/)) {
    if (!line.startsWith('# ')) continue;
    const t = line.slice(2).trim();
    if (t !== '') return t;
  }
  const parser = !path.isAbsolute(sourcePath) && path.win32.isAbsolute(sourcePath) ? path.win32 : path;
  return parser.parse(sourcePath).name;
}

function defaultWarn(message: string): void {
  process.stderr.write(`speed-read library: ${message}\n`);
}

/** Канон пути для сравнения «внутри ли baseDir»; нет fs — берём resolve. */
function canonical(p: string): string {
  try {
    return process.platform === 'win32' && typeof fs.realpathSync.native === 'function'
      ? fs.realpathSync.native(p)
      : fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** Строго ВНУТРИ каталога (сам каталог — не «внутри»). */
function insideBase(baseDir: string, target: string): boolean {
  const rel = path.relative(canonical(baseDir), canonical(target));
  if (rel === '' || path.isAbsolute(rel)) return false;
  const norm = process.platform === 'win32' ? rel.toLowerCase() : rel;
  const [first] = norm.split(path.sep);
  return first !== '..';
}

/**
 * Запись index.json → LibraryItem или null (мусор). Легаси-записи без поля
 * `adapt` (редизайн 5.1 §1) мигрируются как true — НО только в памяти:
 * readIndex ничего не переписывает, файл обновится при первой мутации.
 * Присутствующее, но не-boolean `adapt` — запись невалидна (отбрасывается),
 * та же строгость, что у POST-валидации в app.ts.
 */
function parseItem(e: unknown): LibraryItem | null {
  if (typeof e !== 'object' || e === null) return null;
  const r = e as Record<string, unknown>;
  const valid =
    typeof r.id === 'string' &&
    r.id !== '' &&
    typeof r.title === 'string' &&
    typeof r.kind === 'string' &&
    (LIBRARY_KINDS as readonly string[]).includes(r.kind) &&
    typeof r.project === 'string' &&
    typeof r.path === 'string' &&
    path.isAbsolute(r.path) &&
    typeof r.addedAt === 'string' &&
    !Number.isNaN(Date.parse(r.addedAt)) &&
    (r.sourceId === undefined || (r.kind === 'answer' && validSourceId(r.sourceId))) &&
    (r.adapt === undefined || typeof r.adapt === 'boolean');
  if (!valid) return null;
  const item = r as unknown as Omit<LibraryItem, 'adapt'> & { adapt?: boolean };
  return { ...item, adapt: item.adapt ?? true };
}

function indexFile(baseDir: string): string {
  return path.join(baseDir, 'index.json');
}

/**
 * Прочитать реестр: отсутствующий файл — пустой список молча; ПОБИТЫЙ json
 * или мусор в записях — stderr-warning и пустой/отфильтрованный список,
 * но НЕ исключение (демон живёт дольше одного кривого файла).
 */
export function readIndex(baseDir: string, warn: (m: string) => void = defaultWarn, strict = false): LibraryItem[] {
  const invalid = (message: string): void => {
    warn(message);
    if (strict) throw new Error(message);
  };
  let text: string;
  try {
    text = fs.readFileSync(indexFile(baseDir), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') invalid(`index.json: ${String(err)}`);
    return [];
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    invalid(`index.json не читается (${String(e)})`);
    return [];
  }
  if (!Array.isArray(raw)) {
    invalid('index.json — не массив');
    return [];
  }
  const items = raw
    .map(parseItem)
    .filter((e): e is LibraryItem => e !== null);
  if (items.length !== raw.length) {
    invalid(`index.json: отброшено невалидных записей: ${raw.length - items.length}`);
  }
  return items;
}

/** GET /api/library: newest first; тай-брейк — id, чтобы порядок детерминирован. */
export function listLibrary(ctx: LibraryCtx, warn: (m: string) => void = defaultWarn): LibraryItem[] {
  return readIndex(ctx.baseDir, warn).sort((a, b) => {
    if (a.addedAt !== b.addedAt) return a.addedAt < b.addedAt ? 1 : -1;
    return a.id < b.id ? -1 : 1;
  });
}

export interface AddRequest {
  sourceId?: string;
  sourcePath: string;
  title?: string;
  kind?: string;
  project?: string;
  /** false — документ уже адаптирован агентом, читать как есть; default true. */
  adapt?: boolean;
}

export type AddResult =
  | { ok: true; item: LibraryItem }
  | { ok: false; code: 'bad_source' | 'too_large'; detail: string };

function validSourceId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9._:-]{1,256}$/.test(value);
}

/** 8 hex; повторение в индексе (маловероятно) — переролл. */
function newId(existing: ReadonlySet<string>): string {
  for (;;) {
    const id = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
    if (!existing.has(id)) return id;
  }
}

/**
 * Зарегистрировать файл в библиотеке (СИНХРОНно — вызывающий держит его
 * внутри enqueueLibrary, чтобы два POST не потеряли друг друга). Источник
 * НЕ перемещается: пишем копию + дописываем index.
 *
 * bad_source: не абсолют / нет файла / не .md|.txt / пустой / внутри самой
 * библиотеки (защита от самовсасывания) / неизвестный kind.
 * too_large: > 2 MiB (по стату ДО чтения и по фактическим байтам ПОСЛЕ).
 */
export function addToLibrary(
  ctx: LibraryCtx,
  req: AddRequest,
  warn: (m: string) => void = defaultWarn,
): AddResult {
  const bad = (detail: string): AddResult => ({ ok: false, code: 'bad_source', detail });
  const sourcePath = req.sourcePath.trim();
  if (sourcePath === '' || !path.isAbsolute(sourcePath)) return bad('путь к файлу должен быть абсолютным');
  const ext = path.extname(sourcePath).toLowerCase();
  if (ext !== '.md' && ext !== '.txt') return bad('принимаются только .md и .txt');
  const kind = req.kind ?? 'doc';
  if (!(LIBRARY_KINDS as readonly string[]).includes(kind)) {
    return bad(`kind должен быть одним из: ${LIBRARY_KINDS.join(', ')}`);
  }
  if (req.sourceId !== undefined && (kind !== 'answer' || !validSourceId(req.sourceId))) {
    return bad('некорректный sourceId ответа');
  }
  const items = readIndex(ctx.baseDir, warn, true);
  const existing = req.sourceId === undefined ? undefined : items.find(item => item.sourceId === req.sourceId);
  if (existing && (!existing.adapt || req.adapt !== false)) return { ok: true, item: existing };

  let st: fs.Stats;
  try {
    st = fs.statSync(sourcePath);
  } catch {
    return bad('файл не найден');
  }
  if (!st.isFile()) return bad('это не файл');
  if (insideBase(ctx.baseDir, sourcePath)) return bad('файл уже внутри библиотеки — самовсасывание запрещено');
  if (st.size > LIBRARY_MAX_BYTES) return { ok: false, code: 'too_large', detail: 'файл больше 2 MiB' };
  let buf: Buffer;
  try {
    buf = fs.readFileSync(sourcePath);
  } catch {
    return bad('файл не читается');
  }
  if (buf.byteLength > LIBRARY_MAX_BYTES) return { ok: false, code: 'too_large', detail: 'файл больше 2 MiB' };
  const content = buf.toString('utf8');
  if (content.trim() === '') return bad('файл пуст');

  const title = req.title !== undefined && req.title.trim() !== '' ? req.title : defaultTitle(content, sourcePath);
  const project = req.project !== undefined && req.project.trim() !== '' ? req.project : path.basename(process.cwd());
  const addedAt = existing?.addedAt ?? new Date().toISOString();
  const id = existing?.id ?? newId(new Set(items.map((e) => e.id)));
  const stamp = addedAt.slice(0, 16).replace(':', '-'); // «:» в имя файла нельзя
  const projectSlug = slugify(project);
  const titleSlug = slugify(title);
  const dir = path.join(ctx.baseDir, projectSlug !== '' ? projectSlug : 'default');
  const copyPath = path.join(dir, `${stamp}-${titleSlug !== '' ? titleSlug : 'doc'}-${id}${existing ? '-adapted' : ''}.md`);

  const item: LibraryItem = {
    id,
    title,
    kind: kind as LibraryKind,
    project,
    path: copyPath,
    addedAt,
    adapt: req.adapt ?? true,
    ...(req.sourceId === undefined ? {} : { sourceId: req.sourceId }),
  };
  fs.mkdirSync(dir, { recursive: true });
  writeFileAtomic(copyPath, content); // tmp+rename: читатель не увидит полутралый markdown
  // The old entry keeps pointing to valid bytes until the atomic index replace succeeds.
  const next = existing ? items.map(old => old === existing ? item : old) : [...items, item];
  try {
    writeFileAtomic(indexFile(ctx.baseDir), JSON.stringify(next, null, 2));
  } catch (err) {
    fs.rmSync(copyPath, { force: true });
    throw err;
  }
  if (existing && insideBase(ctx.baseDir, existing.path)) {
    try { fs.rmSync(existing.path, { force: true }); } catch (err) { warn(String(err)); }
  }
  return { ok: true, item };
}

/**
 * Снять запись с файла-копией (внутри enqueueLibrary). false — id нет в
 * реестре. Копия удаляется только если лежит внутри baseDir: реестр мог
 * «починить» руками путь наружу — бить чужие файлы библиотека не вправе.
 */
export function deleteFromLibrary(
  ctx: LibraryCtx,
  id: string,
  warn: (m: string) => void = defaultWarn,
): boolean {
  const items = readIndex(ctx.baseDir, warn, true);
  const index = items.findIndex((e) => e.id === id);
  if (index < 0) return false;
  const [removed] = items.splice(index, 1);
  writeFileAtomic(indexFile(ctx.baseDir), JSON.stringify(items, null, 2));
  if (removed !== undefined && insideBase(ctx.baseDir, removed.path)) {
    try {
      fs.rmSync(removed.path, { force: true });
    } catch {
      // копия переживёт запись: каталог чужой/заблокирован — индекс чище не станет
    }
  }
  return true;
}
