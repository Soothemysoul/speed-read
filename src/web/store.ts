import type { BoundaryMode, ReadingProgram } from '../core/types.ts';
import { clampWpm, type WordView } from '../core/engine.ts';
import type { OrpRule } from '../core/orp.ts';
import {
  deserializeProgress,
  serializeProgress,
  type ProgressState,
} from '../core/progress.ts';
import type { PaletteKey } from './theme.ts';

/**
 * Настройки и прогресс поверх localStorage (spec §2.3).
 *
 * Прогресс несёт обязанности ledger T11a/b:
 *  - view/wpm/mtime СаниТИЗИРУЮТСЯ ДО клампа (review R1 F1): не-конечные числа
 *    NaN-ятся в JSON и убивали бы хорошую запись — такой write ОТВЕРГАЕТСЯ
 *    целиком (возврат — last stored / null, ничего не перезаписывается);
 *    дробные индексы — Math.floor (round мог бы показать за конец);
 *  - view клампится границами ПРОГРАММЫ (counts) ДО записи, и кламп обязан
 *    дать RESTORABLE позицию (review R1 F2): в пустую (heading-only) секцию —
 *    шаг назад к ближайшей контентной (последний блок/последнее слово),
 *    назад некуда — шаг вперёд (первый блок); контента нет нигде — reject;
 *  - wordIdx −1 легален только как позиция static-блока (соглашение
 *    engine ↔ progress), в words-блоке нижняя граница 0;
 *  - wpm — единый источник core/engine.clampWpm (snap 25 + диапазон):
 *    хранимая и эффективная (engine) скорость не разъезжаются (M-3);
 *  - deep-compare с последним сохранённым: идентичная запись не пишется
 *    (не дёргается updatedAt, не трогается localStorage).
 */

// ── settings ────────────────────────────────────────────────────────────────

export const SETTINGS_KEY = 'sr.settings';

/** Диапазон wpm spec §4; тот же, что у CLI (--wpm) — скован тестом. */
export const MIN_WPM = 50;
export const MAX_WPM = 1200;

/** Разумные границы масштаба шрифта (px); fallback — default. */
export const FONT_SCALE_MIN = 12;
export const FONT_SCALE_MAX = 96;

/**
 * plan 3.5 T3 (решения №2/8/10): бюджет поля зрения (половин, букв от визира
 * до края), пол авто-фита (px), допустимые высоты сцены (px).
 *
 * Приёмка 2026-11-13: stageHeight — СВОБОДНЫЙ диапазон 130..500 (кламп вместо
 * allowlist 130/190/230); старые сохранённые значения остаются валидными.
 */
export const FIELD_BUDGET_MIN = 4;
export const FIELD_BUDGET_MAX = 8;
export const FIT_FLOOR_MIN = 20;
export const FIT_FLOOR_MAX = 30;
export const STAGE_HEIGHT_MIN = 130;
export const STAGE_HEIGHT_MAX = 500;

/** приёмка 2026-11-13: масштаб интерфейса (zoom корня Chrome), пауз, ширина панели. */
export const UI_SCALE_MIN = 0.6;
export const UI_SCALE_MAX = 2.5;
export const PAUSE_SCALE_MIN = 0.5;
export const PAUSE_SCALE_MAX = 2.0;
export const PANEL_WIDTH_MIN = 400;
export const PANEL_WIDTH_MAX = 1400;

/** приёмка 2026-11-13: максимальная длина имени пресета экрана. */
export const PRESET_NAME_MAX = 24;

/**
 * Вертикальное смещение карточки от центра вьюпорта (px), ключ persist-настройки:
 * drag за хедер (+) / dblclick-сброс (0).
 *
 * Живая приёмка 2026-11-14: это ЖЁСТКИЙ ПОТОЛОК ВАЛИДАЦИИ от мусора в хранилище
 * (1200px), а не лимит перетаскивания. Главный страж — computeVisualOffset в
 * Chrome.tsx (приёмка 2026-11-15): живой free-кламп + жёсткий кап достижимости
 * хедера cardTop ∈ [4, vh − 48]; transform, drag-старт и запись в store живут на
 * его клипнутом значении (pointerup self-heal'ит невалидный хранённый offset).
 * Прежние ±300 оказывались преградой в высоком редакторном кадре: карточка не
 * доходила до края «потому что 300». clampCardOffset остаётся последним рубежом
 * store: offset крупнее любого экрана в хранилище не приживается.
 */
export const CARD_OFFSET_MAX = 1200;

/** Числовой вход → целый offset в [−1200, +1200]; не-конечное → 0 (центр). */
export function clampCardOffset(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.min(CARD_OFFSET_MAX, Math.max(-CARD_OFFSET_MAX, Math.round(v)));
}

/** Общий помощник: не-конечное → default, иначе round (2 dec для дробных) + clamp. */
function clampNum(v: number, lo: number, hi: number, dflt: number, decimals = 0): number {
  if (!Number.isFinite(v)) return dflt;
  const factor = 10 ** decimals;
  const snapped = Math.round(v * factor) / factor;
  return Math.min(hi, Math.max(lo, snapped));
}

/** приёмка 2026-11-13: масштаб интерфейса → 0.6..2.5 (×2 децимали, сетка слайдера .05). */
export function clampUiScale(v: number): number {
  return clampNum(v, UI_SCALE_MIN, UI_SCALE_MAX, DEFAULT_SETTINGS.uiScale, 2);
}

/** приёмка 2026-11-13: масштаб силы пауз → 0.5..2.0. */
export function clampPauseScale(v: number): number {
  return clampNum(v, PAUSE_SCALE_MIN, PAUSE_SCALE_MAX, DEFAULT_SETTINGS.pauseScale, 2);
}

/** приёмка 2026-11-13: ширина панели → целые 400..1400 px. */
export function clampPanelWidth(v: number): number {
  return clampNum(v, PANEL_WIDTH_MIN, PANEL_WIDTH_MAX, DEFAULT_SETTINGS.panelWidth);
}

/** приёмка 2026-11-13: высота сцены → целые 130..500 px (free slider вместо allowlist). */
export function clampStageHeight(v: number): number {
  return clampNum(v, STAGE_HEIGHT_MIN, STAGE_HEIGHT_MAX, DEFAULT_SETTINGS.stageHeight);
}

/**
 * приёмка 2026-11-13: пресет экрана — набор «экраных» настроек, применяемых
 * одним кликом (редактор тоже будет их рисовать, отсюда экспорт типа).
 */
export interface ScreenPreset {
  name: string;
  uiScale: number;
  stageHeight: number;
  panelWidth: number;
}

export interface Settings {
  wpm: number;
  boundary: BoundaryMode;
  autoTiming: boolean;
  palette: PaletteKey;
  fontScale: number;
  /** букв в половину поля (fit-формула решения №2), 4..8 */
  fieldBudget: number;
  /** нижняя граница кегля авто-фита (px), 20..30 */
  fitFloor: number;
  /** высота сцены, px: 130 | 190 | 230 (решение №8) */
  stageHeight: number;
  /** «театр»: тонировка хрома на время воспроизведения (решение №9) */
  theater: boolean;
  /** останавливаться на статике (решение №5); false — passthrough */
  staticHalt: boolean;
  /** вертикальное смещение карточки от центра, px (drag за хедер), ±300 */
  cardOffset: number;
  /**
   * §11 п. 1 (приёмка 2026-11-12): правило точки фиксации — 'third' (Spritz 1/3,
   * дефолт: владелец попробовал центр и вернулся) | 'center' (середина слова).
   * Приёмка 2026-11-13: селектор убран из панели, поле живёт в store (совместимость).
   */
  orpRule: OrpRule;
  /** §11 п. 14: направляющие сцены — рельсы / перекрестие / выкл (дефолт rails) */
  stageGuides: StageGuides;
  /**
   * приёмка 2026-11-13: масштаб интерфейса (inline `zoom` корня Chrome), 0.6..2.5.
   * clientWidth/Height сцены Chromium возвращает в CSS-px ДО zoom — авто-фит
   * считается по реальной ширине и от масштаба не ездит.
   */
  uiScale: number;
  /** приёмка 2026-11-13: масштаб СИЛЫ пауз (engine), 0.5..2.0; голые слова не тронуты */
  pauseScale: number;
  /** приёмка 2026-11-13: ширина панели, px (CSS-переменная --appw), 400..1400 */
  panelWidth: number;
  /** приёмка 2026-11-13: сохранённые пресеты экрана (имя + uiScale/stageHeight/panelWidth) */
  presets: ScreenPreset[];
}

/** §11 п. 14 (приёмка 2026-11-12): вид направляющих сцены. */
export type StageGuides = 'rails' | 'cross' | 'off';

export const DEFAULT_SETTINGS: Settings = {
  // polish task 7: 425, не 420 — wpm клампится clampWpm по сетке 25, и 420 был
  // дефолтом, который движок никогда не принимал (хранёная скорость ≠ эффективная)
  wpm: 425,
  boundary: 'all',
  autoTiming: true,
  palette: 'A',
  fontScale: 36,
  fieldBudget: 6,
  fitFloor: 24,
  stageHeight: 190,
  theater: true,
  staticHalt: false,
  cardOffset: 0,
  orpRule: 'third',
  stageGuides: 'rails',
  uiScale: 1,
  pauseScale: 1,
  panelWidth: 900,
  presets: [],
};

const BOUNDARIES: readonly BoundaryMode[] = ['h1', 'h1h2', 'all', 'off'];
const PALETTE_KEYS: readonly PaletteKey[] = ['A', 'B', 'C', 'D', 'E', 'F'];
const ORP_RULES: readonly OrpRule[] = ['third', 'center'];
const STAGE_GUIDES: readonly StageGuides[] = ['rails', 'cross', 'off'];

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

const isWpm = (v: unknown): v is number => isInt(v) && v >= MIN_WPM && v <= MAX_WPM;

const isFontScale = (v: unknown): v is number =>
  isInt(v) && v >= FONT_SCALE_MIN && v <= FONT_SCALE_MAX;

const inRange = (lo: number, hi: number) => (v: unknown): v is number =>
  isInt(v) && v >= lo && v <= hi;

const isFieldBudget = inRange(FIELD_BUDGET_MIN, FIELD_BUDGET_MAX);
const isFitFloor = inRange(FIT_FLOOR_MIN, FIT_FLOOR_MAX);

const boolOr = (v: unknown, dflt: boolean): boolean => (typeof v === 'boolean' ? v : dflt);

/** Чтение настроек: любой битый вход → defaults; каждое поле валидируется отдельно. */
export function loadSettings(): Settings {
  let raw: unknown;
  try {
    raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '');
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
  if (typeof raw !== 'object' || raw === null) return { ...DEFAULT_SETTINGS };
  const r = raw as Record<string, unknown>;
  const num = (v: unknown): number => (typeof v === 'number' ? v : Number.NaN);
  return {
    wpm: isWpm(r.wpm) ? clampWpm(r.wpm) : DEFAULT_SETTINGS.wpm,
    boundary: BOUNDARIES.includes(r.boundary as BoundaryMode)
      ? (r.boundary as BoundaryMode)
      : DEFAULT_SETTINGS.boundary,
    autoTiming: typeof r.autoTiming === 'boolean' ? r.autoTiming : DEFAULT_SETTINGS.autoTiming,
    palette: PALETTE_KEYS.includes(r.palette as PaletteKey)
      ? (r.palette as PaletteKey)
      : DEFAULT_SETTINGS.palette,
    fontScale: isFontScale(r.fontScale) ? r.fontScale : DEFAULT_SETTINGS.fontScale,
    fieldBudget: isFieldBudget(r.fieldBudget) ? r.fieldBudget : DEFAULT_SETTINGS.fieldBudget,
    fitFloor: isFitFloor(r.fitFloor) ? r.fitFloor : DEFAULT_SETTINGS.fitFloor,
    // приёмка 2026-11-13: free-диапазон — число клампится (уехавший не сбрасывается),
    // не-число/не-конечное → default (как cardOffset)
    stageHeight: clampStageHeight(num(r.stageHeight)),
    theater: boolOr(r.theater, DEFAULT_SETTINGS.theater),
    staticHalt: boolOr(r.staticHalt, DEFAULT_SETTINGS.staticHalt),
    // число и конечно → clamp (сохранённый «уехавший» offset не сбрасываем в 0);
    // не-число/undefined → default 0 (центр)
    cardOffset:
      typeof r.cardOffset === 'number' && Number.isFinite(r.cardOffset)
        ? clampCardOffset(r.cardOffset)
        : DEFAULT_SETTINGS.cardOffset,
    orpRule: ORP_RULES.includes(r.orpRule as OrpRule) ? (r.orpRule as OrpRule) : DEFAULT_SETTINGS.orpRule,
    stageGuides: STAGE_GUIDES.includes(r.stageGuides as StageGuides)
      ? (r.stageGuides as StageGuides)
      : DEFAULT_SETTINGS.stageGuides,
    uiScale: clampUiScale(num(r.uiScale)),
    pauseScale: clampPauseScale(num(r.pauseScale)),
    panelWidth: clampPanelWidth(num(r.panelWidth)),
    presets: sanitizePresets(r.presets),
  };
}

/**
 * приёмка 2026-11-13: чистка пресетов экрана — не-массив → []; элементы без
 * валидного имени (не-строка/пустое/длиннее PRESET_NAME_MAX) или с битыми
 * числами (не-число/не-конечное — clampNum их НЕ спасает, элемент выбрасывается)
 * — выбросны; числа валидные — клампятся; дубликаты имён: ПОЗДНЕЙШИЙ перезаписывает
 * значения, позиция — первого вхождения (порядок списка не скачет).
 */
function sanitizePresets(v: unknown): ScreenPreset[] {
  if (!Array.isArray(v)) return [];
  const out: ScreenPreset[] = [];
  const byName = new Map<string, ScreenPreset>();
  for (const item of v) {
    if (typeof item !== 'object' || item === null) continue;
    const p = item as Record<string, unknown>;
    const name = typeof p.name === 'string' ? p.name.trim() : '';
    if (name === '' || name.length > PRESET_NAME_MAX) continue;
    const nums = [p.uiScale, p.stageHeight, p.panelWidth];
    if (!nums.every((n) => typeof n === 'number' && Number.isFinite(n))) continue;
    const preset: ScreenPreset = {
      name,
      uiScale: clampUiScale(p.uiScale as number),
      stageHeight: clampStageHeight(p.stageHeight as number),
      panelWidth: clampPanelWidth(p.panelWidth as number),
    };
    if (!byName.has(name)) out.push(preset); // позиция первого вхождения
    byName.set(name, preset); // перезапись значений (позднейший громче)
  }
  return out.map((p) => byName.get(p.name) as ScreenPreset);
}

export function saveSettings(s: Settings): void {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
}

// ── progress ────────────────────────────────────────────────────────────────

/** Минимальный «скелет» программы для клампов: kind блоков + число слов. */
export type BlockCounts = { kind: 'words'; words: number } | { kind: 'static' };
export interface ProgramCounts {
  sections: { blocks: BlockCounts[] }[];
}

export function programCounts(program: ReadingProgram): ProgramCounts {
  return {
    sections: program.sections.map((s) => ({
      blocks: s.blocks.map((b): BlockCounts =>
        b.kind === 'words' ? { kind: 'words', words: b.words.length } : { kind: 'static' },
      ),
    })),
  };
}

/** прогресс-ключей в localStorage не должно быть больше этого числа (см. evictOldProgress) */
export const PROGRESS_MAX_KEYS = 50;
const PROGRESS_PREFIX = 'sr.progress.';

/**
 * план 4 T5: вариант читаемого текста. Адаптированный пересказ живёт в СВОЁМ
 * прогресс-ключе — суффикс `#adapted` внутри encodeURIComponent(path):
 *   original → sr.progress.<enc(path)>   (СТАРЫЙ ключ без суффикса, миграция нулевая),
 *   adapted  → sr.progress.<enc(path + '#adapted')>.
 * Формат самой записи (core/progress.ProgressState) не меняется: path в теле —
 * без суффикса, суффикс несёт только ключ.
 */
export type ProgressVariant = 'original' | 'adapted';
const ADAPT_SUFFIX = '#adapted';

export function progressKey(path: string, variant: ProgressVariant = 'original'): string {
  return PROGRESS_PREFIX + encodeURIComponent(variant === 'adapted' ? path + ADAPT_SUFFIX : path);
}

/**
 * polish task 8: sr.progress.* — единственный неограниченный писатель localStorage
 * (каждый открывавшийся файл оставляет запись, и сам он не вытесняется никогда) —
 * со временем упёрся бы в квоту хранилища. После УСПЕШНОЙ записи держим потолок
 * в 50 документов, вытесняя записи по самому старому updatedAt (LRU).
 *
 * Решение: ЛИНЕЙНЫЙ СКАН localStorage, а не отдельный индексный ключ
 * 'sr.progress.index'. (1) Индекс — вторая копия истины: разъезжается с записями
 * при падении между двумя setItem и требует поддержки во всех местах правки
 * (saveProgress/clearProgress/ручные чистки), а скан читает сами записи и
 * валидирует их deserializeProgress — битая запись сама становится жертвой №1.
 * (2) Стоимость O(n), n ≤ 51, вызов — раз на фактическую запись (раз в 10
 * показанных слов) — микросекунды, индексом экономить нечего.
 *
 * план 4 T5: ПОТОЛОК НА ВАРИАНТ, НЕ НА ФАЙЛ: ключи делятся на две суффиксные
 * группы (adapted-ключи — это enc-хвост '%23adapted', т.к. '#' кодируется в %23;
 * остальные — original) и вытесняются независимо, максимум по PROGRESS_MAX_KEYS
 * в каждой. encodeURIComponent инъекций не создаёт: '%' сам кодируется в '%25',
 * так что хвост группы однозначен.
 */
const ADAPTED_KEY_TAIL = encodeURIComponent(ADAPT_SUFFIX); // '%23adapted'

function evictOldProgress(): void {
  const groups = new Map<ProgressVariant, { key: string; updatedAt: number }[]>();
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key === null || !key.startsWith(PROGRESS_PREFIX)) continue;
    const rec = deserializeProgress(localStorage.getItem(key) ?? '');
    const t = rec === null ? NaN : Date.parse(rec.updatedAt);
    const variant: ProgressVariant = key.endsWith(ADAPTED_KEY_TAIL) ? 'adapted' : 'original';
    const list = groups.get(variant) ?? [];
    groups.set(variant, list);
    // нечитаемый «возраст» — вытесняется первым
    list.push({ key, updatedAt: Number.isNaN(t) ? -Infinity : t });
  }
  for (const keys of groups.values()) {
    if (keys.length <= PROGRESS_MAX_KEYS) continue;
    keys.sort((a, b) => a.updatedAt - b.updatedAt);
    for (const k of keys.slice(0, keys.length - PROGRESS_MAX_KEYS)) localStorage.removeItem(k.key);
  }
}

export function loadProgress(path: string, variant: ProgressVariant = 'original'): ProgressState | null {
  const raw = localStorage.getItem(progressKey(path, variant));
  return raw === null ? null : deserializeProgress(raw);
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function isSameSaved(a: ProgressState, b: ProgressState): boolean {
  return (
    a.path === b.path &&
    a.mtimeMs === b.mtimeMs &&
    a.wpm === b.wpm &&
    a.view.sectionIdx === b.view.sectionIdx &&
    a.view.blockIdx === b.view.blockIdx &&
    a.view.wordIdx === b.view.wordIdx
  );
}

/**
 * Кламп view в СУЩЕСТВУЮЩУЮ (seek-able движком) позицию. null — в программе
 * нет ни одного блока: сохранять нечего (review R1 F2).
 */
function snapToPosition(counts: ProgramCounts, view: WordView): WordView | null {
  const n = counts.sections.length;
  if (n === 0) return null;
  const hasContent = (i: number): boolean => (counts.sections[i]?.blocks.length ?? 0) > 0;

  let si = clamp(view.sectionIdx, 0, n - 1);
  if (!hasContent(si)) {
    let back = si - 1;
    while (back >= 0 && !hasContent(back)) back--;
    if (back >= 0) {
      // назад: продолжаем «додочитать» предыдущую секцию — её последний блок/слово
      const blocks = counts.sections[back].blocks;
      const last = blocks[blocks.length - 1];
      return {
        sectionIdx: back,
        blockIdx: blocks.length - 1,
        wordIdx: last.kind === 'static' ? -1 : Math.max(0, last.words - 1),
      };
    }
    let fwd = si + 1;
    while (fwd < n && !hasContent(fwd)) fwd++;
    if (fwd >= n) return null; // контента нет нигде
    const first = counts.sections[fwd].blocks[0]; // вперёд: в начало следующего куска
    return { sectionIdx: fwd, blockIdx: 0, wordIdx: first.kind === 'static' ? -1 : 0 };
  }

  const blocks = counts.sections[si].blocks;
  const bi = clamp(view.blockIdx, 0, blocks.length - 1);
  const block = blocks[bi];
  // −1 — только позиция в static-блоке (contract engine ↔ progress).
  const wordIdx = block.kind === 'static' ? -1 : clamp(view.wordIdx, 0, Math.max(0, block.words - 1));
  return { sectionIdx: si, blockIdx: bi, wordIdx };
}

/**
 * Сохранить позицию. Невалидные (не-конечные) view/wpm/mtime — write
 * ОТВЕРГАЕТСЯ: возвращается last stored (или null, если записи нет),
 * localStorage не трогается — хороший рекорд переживает мусорный вызов
 * (review R1 F1). В остальном view/wpm нормализуются (клампы/snap) перед
 * записью; при «идент» — прежнее состояние, updatedAt не обновляется.
 */
export function saveProgress(
  path: string,
  mtimeMs: number,
  view: WordView,
  wpm: number,
  counts: ProgramCounts,
  variant: ProgressVariant = 'original',
): ProgressState | null {
  const finite =
    Number.isFinite(mtimeMs) &&
    Number.isFinite(wpm) &&
    Number.isFinite(view.sectionIdx) &&
    Number.isFinite(view.blockIdx) &&
    Number.isFinite(view.wordIdx);
  if (!finite) return loadProgress(path, variant);

  // floor дробных индексов — round показал бы за конец или в несуществующую
  // ячейку (engine.seek на ней no-op'ится, позиция потерялась бы молча).
  const floored: WordView = {
    sectionIdx: Math.floor(view.sectionIdx),
    blockIdx: Math.floor(view.blockIdx),
    wordIdx: Math.floor(view.wordIdx),
  };
  const snapped = snapToPosition(counts, floored);
  if (snapped === null) return loadProgress(path, variant);

  const next: ProgressState = {
    path,
    mtimeMs,
    view: snapped,
    wpm: clampWpm(wpm),
    updatedAt: new Date().toISOString(),
  };

  const prev = loadProgress(path, variant);
  if (prev !== null && isSameSaved(prev, next)) return prev;

  localStorage.setItem(progressKey(path, variant), serializeProgress(next));
  evictOldProgress(); // polish task 8: потолок держим ПОСЛЕ успешной записи (rejected write — не трогает чужое)
  return next;
}

export function clearProgress(path: string, variant: ProgressVariant = 'original'): void {
  localStorage.removeItem(progressKey(path, variant));
}
