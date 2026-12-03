import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ADAPT_POLL_MS,
  DRAWER_CSS,
  MTIME_POLL_MS,
  Reader,
  READER_CSS,
  SAVE_EVERY_WORDS,
  errorReason,
  readerSettings,
  stripAdapt,
} from './Reader.tsx';
import type { FetchImpl } from './api.ts';
import {
  DEFAULT_SETTINGS,
  loadProgress,
  loadSettings,
  progressKey,
  saveSettings,
  type Settings,
} from './store.ts';
import { serializeProgress } from '../core/progress.ts';
import { RsvpEngine } from '../core/engine.ts';

/**
 * Reader.tsx — файл-цикл страницы #/read (task 11, spec §5/§6).
 *
 * Цикл: fetchDoc → (error-card | buildReadingProgram → resume-card → сеанс).
 * Сеанс = useReader + Chrome + Stage; в нём же progress-save, глобальный keydown
 * (Space/↑↓/←→/R) с гардами «панель открыта» / «фокус в интерактивном поле» и
 * mtime-опрос 5 с, снимаемый на скрытой вкладке (visibilitychange).
 *
 * ТАРЕЛКА ТАЙМИНГОВ (wpm 500, autoTiming off): база = round(60000/500) = 120 мс,
 * §10 capture-буст первого слова слова = max(120, round(60000/500*2.5)) = 300 мс.
 * ⇒ ordinal n≥1 показан в t = 300 + 120·(n−1); ordinal 0 — в t=0.
 * done — на 120 мс после последнего слова (30 слов ⇒ ordinal 29 в 3660, done в 3780).
 *
 * ВАЖНО ПРО ТЕСТЫ: несколько setTimeout'ов, отработавших в ОДНОМ act(), React
 * бачит в один render — effect видит только ПОСЛЕДНИй snapshot, и счётчик
 * «каждые 10 слов» недосчитался бы слов. Поэтому readTo() шагает ПО СЛОВУ,
 * каждый шаг своим act() — как в настоящем планировщике.
 */

// ── fixtures ────────────────────────────────────────────────────────────────

const PATH = 'C:\\docs\\guide.md';
const OTHER = 'C:\\docs\\other.md';

const fakeRes = (body: unknown, status = 200): Response =>
  ({ status, json: async () => body }) as unknown as Response;

/** одна секция, 30 слов — без границ раздела: тайминги предсказуемы */
const MD30 = '# A\n\n' + Array.from({ length: 30 }, (_, i) => 'w' + (i + 1)).join(' ') + '\n';
const MD30X = '# A\n\n' + Array.from({ length: 30 }, (_, i) => 'x' + (i + 1)).join(' ') + '\n';
/** три секции по 3 слова — для resume и границ */
const MD3 = '# A\n\none two three\n\n# B\n\nred green blue\n\n# C\n\ncat dog mouse\n';
/**
 * три секции по 6 слов — смена boundary в середине чтения (review I-3):
 * structure программы от boundary НЕ зависит (заголовок всегда даёт секцию,
 * режим лишь решает, остановка ли на ней), так что (section,block,word)
 * переводится в новую программу один-в-один.
 */
const six = (p: string): string => Array.from({ length: 6 }, (_, i) => p + (i + 1)).join(' ');
const MDS6 = `# A\n\n${six('a')}\n\n# B\n\n${six('b')}\n\n# C\n\n${six('c')}\n`;
/** words + static (код-блок) в одной секции: awaitStatic — своя остановка */
const MDSTATIC = `# A\n\n${six('a')}\n\n\`\`\`\ncode line\n\`\`\`\n\n# B\n\n${six('b')}\n`;

interface DocState {
  path: string;
  mtimeMs: number;
  content: string;
  status: number;
  error: string | null;
}

function docSource(over: Partial<DocState> = {}) {
  const state: DocState = {
    path: PATH,
    mtimeMs: 1000,
    content: MD30,
    status: 200,
    error: null,
    ...over,
  };
  let calls = 0;
  let docs = 0;
  let stats = 0;
  const fetchImpl: FetchImpl = vi.fn(async (url: string) => {
    calls++;
    if (state.error !== null) return fakeRes({ error: state.error }, state.status);
    // /api/stat — лёгкий маршрут опроса mtime: без контента, без серверных recents
    if (url.startsWith('/api/stat')) {
      stats++;
      return fakeRes({ mtimeMs: state.mtimeMs, size: state.content.length });
    }
    docs++;
    return fakeRes({
      path: state.path,
      mtimeMs: state.mtimeMs,
      size: state.content.length,
      content: state.content,
    });
  });
  return {
    state,
    fetchImpl,
    calls: (): number => calls,
    docCalls: (): number => docs,
    statCalls: (): number => stats,
  };
}

/** wpm 500 + autoTiming off; остальное — дефолты store */
const BASE: Settings = { ...DEFAULT_SETTINGS, wpm: 500, autoTiming: false };

// ── harness ─────────────────────────────────────────────────────────────────

/** долить микротask'и: fetch → res.json() → .then(setState) */
async function settle(times = 6): Promise<void> {
  for (let i = 0; i < times; i++) await act(async () => {});
}

const rawTick = (ms: number): void =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });

/** виртуальные часы теста: все тики идут через tick/readTo, чтобы не вычитать дельты */
let clock = 0;

const tick = (ms: number): void => {
  rawTick(ms);
  clock += ms;
};

/** показать ровно ordinal N: шаг по словам, каждый своим act() (без батчинга) */
const BASE_MS = 120; // round(60000/500)
const BOOST_MS = 300; // §10 capture-буст: max(120, round(60000/500*2.5))
/** момент, когда показан ordinal n (0 — сразу после play) */
const showTime = (n: number): number => (n <= 0 ? 0 : BOOST_MS + BASE_MS * (n - 1));

function readTo(target: number): void {
  for (let n = 1; n <= target; n++) {
    const delta = showTime(n) - clock;
    if (delta > 0) tick(delta);
  }
}

function reader(
  src: { fetchImpl: FetchImpl } = docSource(),
  props: { wpm?: number; flow?: boolean; adapt?: boolean } = {},
) {
  const view = render(<Reader file={PATH} fetchImpl={src.fetchImpl} {...props} />);
  return { ...view, src };
}

/**
 * план 4 T5: мок GET /api/adapted — очередь ответов по номеру вызова (последний
 * повторяется), /api/doc и /api/stat считаются отдельно: тесты проверяют, что
 * adapted-вход НЕ трогает /api/doc без явного переключения и не поллитат stat.
 */
function adaptSource(opts: { adapted?: Array<{ status: number; body: unknown }>; docBody?: unknown } = {}) {
  const seq = opts.adapted ?? [{ status: 200, body: { content: MD30 } }];
  let adapted = 0;
  let docs = 0;
  let stats = 0;
  const fetchImpl: FetchImpl = vi.fn(async (url: string) => {
    if (url.startsWith('/api/adapted')) {
      const step = seq[Math.min(adapted, seq.length - 1)];
      adapted++;
      return fakeRes(step.body, step.status);
    }
    if (url.startsWith('/api/stat')) {
      stats++;
      return fakeRes({ mtimeMs: 1000, size: MD30.length });
    }
    docs++;
    return fakeRes(opts.docBody ?? { path: PATH, mtimeMs: 1000, size: MD30.length, content: MD30 });
  });
  return {
    fetchImpl,
    adaptedCalls: (): number => adapted,
    docCalls: (): number => docs,
    statCalls: (): number => stats,
  };
}

const ADAPTING = (done: number, total: number): { status: number; body: unknown } => ({
  status: 202,
  body: { jobId: 'j1', status: 'adapting', doneSections: done, totalSections: total },
});
const ADAPT_READY = (content = MD30): { status: number; body: unknown } => ({
  status: 200,
  body: { content },
});

const stageWord = (): string =>
  ['.wb', '.wo', '.wa'].map((s) => document.querySelector(s)?.textContent ?? '').join('');

const engineState = (): string | null => screen.getByTestId('chrome').getAttribute('data-state');

let writes: string[] = [];
const realSetItem = Storage.prototype.setItem.bind(localStorage);
const progressWrites = (): number => writes.filter((k) => k === progressKey(PATH)).length;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  saveSettings(BASE);
  writes = [];
  clock = 0;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
    writes.push(String(k));
    realSetItem(String(k), String(v));
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
  window.location.hash = '';
});

const space = (): void => {
  fireEvent.keyDown(window, { code: 'Space', key: ' ' });
};
const key = (k: string): void => {
  fireEvent.keyDown(window, { key: k });
};
const saved = () => loadProgress(PATH);
/**
 * Заложить запись прогресса В ОБХОД store.saveSettings (пишем напрямую, чтобы
 * кламп/де-dup не участвовали в тесте) и обнулить счётчик записей теста.
 */
function seedProgress(
  view: { sectionIdx: number; blockIdx: number; wordIdx: number },
  mtimeMs = 1000,
): void {
  realSetItem(
    progressKey(PATH),
    serializeProgress({ path: PATH, mtimeMs, view, wpm: 500, updatedAt: '2026-11-09T00:00:00.000Z' }),
  );
  writes = [];
}
/** fetchImpl как vitest-мок (API-клиент принимает plain FetchImpl) */
const mockFetch = (f: FetchImpl): unknown[][] =>
  (f as unknown as { mock: { calls: unknown[][] } }).mock.calls;

/* ─────────────────────────── загрузка и ошибка ─────────────────────────── */

describe('Reader: загрузка', () => {
  it('пока fetch не вернулся — статус «загрузка», Chrome не смонтирован', () => {
    reader();
    expect(screen.getByTestId('reader-status').textContent).toBe('загрузка');
    expect(screen.queryByTestId('chrome')).toBeNull();
  });

  it('успех → Chrome с именем файла (realpath с сервера) и сценой', async () => {
    const src = docSource();
    reader(src);
    await settle();
    expect(screen.getByTestId('chrome')).toBeTruthy();
    expect(screen.getByTestId('chrome-file').textContent).toBe('guide.md');
    expect(screen.queryByTestId('reader-status')).toBeNull();
    expect(src.fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(mockFetch(src.fetchImpl)[0][0])).toBe('/api/doc?path=' + encodeURIComponent(PATH));
  });

  it('400 {error:"ext"} → error-card с причиной и кнопкой «Закрыть»', async () => {
    const src = docSource({ error: 'ext', status: 400 });
    reader(src);
    await settle();
    expect(screen.getByTestId('reader-error').textContent).toContain('не markdown');
    expect(screen.queryByTestId('chrome')).toBeNull();

    fireEvent.click(screen.getByTestId('reader-error-close'));
    expect(window.location.hash).toBe('#/');
    const before = src.calls();
    tick(MTIME_POLL_MS * 3);
    expect(src.calls()).toBe(before); // на ошибке не опрашиваем
  });

  it('network-отказ → «демон недоступен»', async () => {
    const dead: FetchImpl = async () => {
      throw new TypeError('fetch failed');
    };
    render(<Reader file={PATH} fetchImpl={dead} />);
    await settle();
    expect(screen.getByTestId('reader-error').textContent).toContain('демон недоступен');
  });

  it('строки причин — spec §6 + коды сервера; неизвестный код как есть', () => {
    expect(errorReason('ext')).toBe('не markdown: можно .md, .markdown, .mdown, .txt');
    expect(errorReason('size')).toBe('файл больше 2 МБ');
    expect(errorReason('missing')).toBe('файл не найден');
    expect(errorReason('not_found')).toBe('файл не найден');
    expect(errorReason('not_abs')).toBe('нужен абсолютный путь');
    expect(errorReason('symlink')).toBe('symlink ведёт в файл не того типа');
    expect(errorReason('network')).toBe('демон недоступен');
    expect(errorReason('weird')).toBe('weird');
  });

  it('смена file-пропа перезапускает цикл', async () => {
    const src = docSource();
    const { rerender } = reader(src);
    await settle();
    rerender(<Reader file={OTHER} fetchImpl={src.fetchImpl} />);
    await settle();
    expect(screen.getByTestId('reader').getAttribute('data-file')).toBe(OTHER);
    expect(src.fetchImpl).toHaveBeenCalledTimes(2);
    expect(String(mockFetch(src.fetchImpl)[1][0])).toContain(encodeURIComponent(OTHER));
  });
});

/* ───────────────────────────── resume-card ──────────────────────────────── */

describe('Reader: resume-card', () => {
  it('нет прогресса → сразу сеанс, карточки нет', async () => {
    reader();
    await settle();
    expect(screen.queryByTestId('resume-card')).toBeNull();
    expect(screen.getByTestId('chrome')).toBeTruthy();
  });

  it('прогресс по path+mtime → «Продолжить с §B, слово 2» и «Сначала»', async () => {
    reader(docSource({ content: MD3 }));
    seedProgress({ sectionIdx: 1, blockIdx: 0, wordIdx: 1 });
    await settle();
    expect(screen.getByTestId('resume-card').textContent).toContain('Продолжить с §B, слово 2');
    expect(screen.getByTestId('resume-fresh').textContent).toBe('Сначала');
    expect(screen.queryByTestId('chrome')).toBeNull();
  });

  // polish task 9: static-позиция (wordIdx −1) — не «слово 0», а «… (таблица/код)».
  it('resume на static-позицию (wordIdx −1) → «… (таблица/код)», а не «слово 0»', async () => {
    reader(docSource({ content: MDSTATIC }));
    seedProgress({ sectionIdx: 0, blockIdx: 1, wordIdx: -1 });
    await settle();
    const text = screen.getByTestId('resume-text').textContent;
    expect(text).toBe('Продолжить с §A, … (таблица/код)');
    expect(text).not.toContain('слово 0');
  });

  it('«Продолжить» → сеанс встаёт на спасённую позицию', async () => {
    reader(docSource({ content: MD3 }));
    seedProgress({ sectionIdx: 1, blockIdx: 0, wordIdx: 1 });
    await settle();
    fireEvent.click(screen.getByTestId('resume-continue'));
    expect(engineState()).toBe('paused');
    expect(stageWord()).toBe('green');
  });

  it('«Сначала» → сеанс с нуля, спасённая позиция не применена', async () => {
    reader(docSource({ content: MD3 }));
    seedProgress({ sectionIdx: 1, blockIdx: 0, wordIdx: 1 });
    await settle();
    fireEvent.click(screen.getByTestId('resume-fresh'));
    expect(engineState()).toBe('idle');
    expect(stageWord()).toBe('');
  });

  it('resume сам не пишет прогресс (первое показанное слово — базовая точка)', async () => {
    reader(docSource({ content: MD3 }));
    seedProgress({ sectionIdx: 1, blockIdx: 0, wordIdx: 1 });
    await settle();
    fireEvent.click(screen.getByTestId('resume-continue'));
    tick(120);
    expect(progressWrites()).toBe(0);
  });

  it('прогресс по другому mtimeMs (файл менялся) → НЕ resume', async () => {
    reader(docSource({ content: MD3 }));
    seedProgress({ sectionIdx: 1, blockIdx: 0, wordIdx: 1 }, 777);
    await settle();
    expect(screen.queryByTestId('resume-card')).toBeNull();
    expect(screen.getByTestId('chrome')).toBeTruthy();
  });

  it('битая запись прогресса (wordIdx=-2) → НЕ resume', async () => {
    realSetItem(
      progressKey(PATH),
      JSON.stringify({
        path: PATH,
        mtimeMs: 1000,
        view: { sectionIdx: 1, blockIdx: 0, wordIdx: -2 },
        wpm: 500,
        updatedAt: '2026-11-09T00:00:00.000Z',
      }),
    );
    writes = [];
    reader(docSource({ content: MD3 }));
    await settle();
    expect(screen.queryByTestId('resume-card')).toBeNull();
    expect(screen.getByTestId('chrome')).toBeTruthy();
  });
});

/* ─────────────────────────── settings из hash ───────────────────────────── */

describe('Reader: разовые переопределения из URL', () => {
  it('readerSettings: wpm через clampWpm, flow=1 ⇒ off, flow=0 ⇒ all; вход не мутируется', () => {
    expect(readerSettings(BASE, {})).toEqual(BASE);
    expect(readerSettings(BASE, { wpm: 700 }).wpm).toBe(700);
    expect(readerSettings(BASE, { wpm: 430 }).wpm).toBe(425);
    expect(readerSettings(BASE, { wpm: Number.NaN }).wpm).toBe(BASE.wpm);
    expect(readerSettings(BASE, { flow: true }).boundary).toBe('off');
    expect(readerSettings(BASE, { flow: false }).boundary).toBe('all');
    expect(BASE.wpm).toBe(500);
    expect(BASE.boundary).toBe('all');
  });

  // M-C (final review): сохранённая скорость — часть сеанса чтения, а не
  // дефолт: reload по mtime, смена boundary и restart обязаны держать её.
  // Цепочка приоритетов: URL ?wpm > progress.wpm > settings.wpm > 425.
  it('resume: progress.wpm=700 при settings.wpm=500 → сеанс читает на 700', async () => {
    realSetItem(
      progressKey(PATH),
      serializeProgress({
        path: PATH,
        mtimeMs: 1000,
        view: { sectionIdx: 0, blockIdx: 0, wordIdx: 3 },
        wpm: 700,
        updatedAt: '2026-11-09T00:00:00.000Z',
      }),
    );
    reader();
    await settle();
    fireEvent.click(screen.getByTestId('resume-continue'));
    await settle();
    expect(screen.getByTestId('wpm-badge').textContent).toBe('700 WPM');
    // и в store не утекает: progress.wpm — сеансовое значение
    expect((JSON.parse(localStorage.getItem('sr.settings')!) as Settings).wpm).toBe(500);
  });

  it('resume: URL ?wpm старше progress.wpm', async () => {
    realSetItem(
      progressKey(PATH),
      serializeProgress({
        path: PATH,
        mtimeMs: 1000,
        view: { sectionIdx: 0, blockIdx: 0, wordIdx: 3 },
        wpm: 700,
        updatedAt: '2026-11-09T00:00:00.000Z',
      }),
    );
    reader(docSource(), { wpm: 600 });
    await settle();
    fireEvent.click(screen.getByTestId('resume-continue'));
    await settle();
    expect(screen.getByTestId('wpm-badge').textContent).toBe('600 WPM');
  });

  it('«Сначала» — без progress.wpm: сеанс идёт на settings.wpm', async () => {
    realSetItem(
      progressKey(PATH),
      serializeProgress({
        path: PATH,
        mtimeMs: 1000,
        view: { sectionIdx: 0, blockIdx: 0, wordIdx: 3 },
        wpm: 700,
        updatedAt: '2026-11-09T00:00:00.000Z',
      }),
    );
    reader();
    await settle();
    fireEvent.click(screen.getByTestId('resume-fresh'));
    await settle();
    expect(screen.getByTestId('wpm-badge').textContent).toBe('500 WPM');
  });

  it('M-C: ↑ (+25) и смена boundary → скорость сеанса НЕ обнуляется', async () => {
    reader(docSource({ content: MDS6 }));
    await settle();
    key('ArrowUp');
    expect(screen.getByTestId('wpm-badge').textContent).toBe('525 WPM');

    fireEvent.click(screen.getByTestId('settings-toggle'));
    fireEvent.change(screen.getByTestId('set-boundary'), { target: { value: 'h1' } });
    // boundary меняет идентичность program → движок пересоздаётся
    expect(screen.getByTestId('wpm-badge').textContent).toBe('525 WPM');
  });

  it('M-C: ↑ (+25) и reload по mtime → скорость сеанса сохраняется', async () => {
    const src = docSource();
    reader(src);
    await settle();
    key('ArrowUp');
    expect(screen.getByTestId('wpm-badge').textContent).toBe('525 WPM');

    // mtime-баннер: opрос видит новый mtime
    src.state.mtimeMs = 2000;
    tick(MTIME_POLL_MS);
    await settle();
    fireEvent.click(screen.getByTestId('mtime-reload'));
    await settle();
    expect(screen.getByTestId('wpm-badge').textContent).toBe('525 WPM');
  });

  it('wpm=700 из хеша → бейдж 700; sr.settings не перезатёрт', async () => {
    reader(docSource(), { wpm: 700 });
    await settle();
    expect(screen.getByTestId('wpm-badge').textContent).toBe('700 WPM');
    expect(JSON.parse(localStorage.getItem('sr.settings')!).wpm).toBe(500);
    expect(saved()).toBeNull();
  });

  it('flow=1 ⇒ program boundary off: читает секцию B без остановки на границе', async () => {
    reader(docSource({ content: MD3 }), { flow: true });
    await settle();
    space();
    readTo(3); // ordinal 3 = «red» — первое слово второй секции
    expect(engineState()).toBe('playing');
    expect(stageWord()).toBe('red');
  });

  it('без flow ⇒ граница секции B останавливает (awaitSection, карточка раздела)', async () => {
    reader(docSource({ content: MD3 }));
    await settle();
    space();
    readTo(3);
    expect(engineState()).toBe('awaitSection');
    // сцена отдаёт место карточке раздела: слова нет, заголовок — в секции и в карточке
    expect(stageWord()).toBe('');
    expect(screen.getByTestId('chrome-section').textContent).toBe('§ B');
    expect(document.querySelector('.card .t')?.textContent).toBe('B');
  });

  // ── review task-1112 I-2: разовое переопределение НЕ имеет права становиться
  // пользовательским дефолтом ни от какой правки панели ──

  it('?wpm=700 + правка мин. кегля в панели → в sr.settings wpm остаётся 500', async () => {
    reader(docSource(), { wpm: 700 });
    await settle();
    expect(screen.getByTestId('wpm-badge').textContent).toBe('700 WPM');

    fireEvent.click(screen.getByTestId('settings-toggle'));
    fireEvent.change(screen.getByTestId('set-floor'), { target: { value: '28' } });
    fireEvent.click(screen.getByTestId('panel-close'));

    const persisted = JSON.parse(localStorage.getItem('sr.settings')!) as Settings;
    expect(persisted.fitFloor).toBe(28); // edited field DOES persist
    expect(persisted.wpm).toBe(500); // …а сеансовый override — нет
    // сеанс продолжает читать на 700: изоляция — это НЕ «override сброшен»
    expect(screen.getByTestId('wpm-badge').textContent).toBe('700 WPM');
  });

  it('?flow=1 + правка палитры → в sr.settings boundary остаётся all', async () => {
    reader(docSource({ content: MD3 }), { flow: true });
    await settle();
    fireEvent.click(screen.getByTestId('settings-toggle'));
    fireEvent.click(screen.getByTestId('set-palette-B'));
    fireEvent.click(screen.getByTestId('panel-close'));

    const persisted = JSON.parse(localStorage.getItem('sr.settings')!) as Settings;
    expect(persisted.palette).toBe('B');
    expect(persisted.boundary).toBe('all');
    // и в сеансе границы остаются выключены: чтение через секцию B без остановки
    space();
    readTo(3);
    expect(engineState()).toBe('playing');
  });

  it('ЯВНАЯ правка скорости в панели при активном ?wpm= перебивает override (сеанс и store)', async () => {
    reader(docSource(), { wpm: 700 });
    await settle();
    fireEvent.click(screen.getByTestId('settings-toggle'));
    fireEvent.change(screen.getByTestId('set-wpm'), { target: { value: '600' } });
    fireEvent.click(screen.getByTestId('panel-close'));

    expect(screen.getByTestId('wpm-badge').textContent).toBe('600 WPM');
    expect((JSON.parse(localStorage.getItem('sr.settings')!) as Settings).wpm).toBe(600);
  });
});

/* ───────────────────────────── progress-save ────────────────────────────── */

describe('Reader: прогресс — каждые 10 слов и на остановку', () => {
  it('первые 10 слов не пишут; пересечения 10 и 20 — по записи', async () => {
    reader();
    await settle();
    expect(progressWrites()).toBe(0);

    space(); // play → ordinal 0
    expect(stageWord()).toBe('w1');
    expect(progressWrites()).toBe(0);

    readTo(SAVE_EVERY_WORDS - 1); // ordinal 9 — ещё не пересечение
    expect(progressWrites()).toBe(0);

    readTo(SAVE_EVERY_WORDS); // ordinal 10
    expect(progressWrites()).toBe(1);
    expect(saved()?.view).toEqual({ sectionIdx: 0, blockIdx: 0, wordIdx: 10 });

    readTo(20);
    expect(progressWrites()).toBe(2);
    expect(saved()?.view.wordIdx).toBe(20);

    const s = saved();
    expect(s?.mtimeMs).toBe(1000);
    expect(s?.wpm).toBe(500);
    expect(s?.path).toBe(PATH);
  });

  it('done — запись на последнем слове, view не за концом', async () => {
    reader();
    await settle();
    space();
    readTo(29); // последнее слово
    expect(progressWrites()).toBe(2); // 10 и 20
    expect(saved()?.view.wordIdx).toBe(20);

    tick(120); // done
    expect(engineState()).toBe('done');
    expect(progressWrites()).toBe(3);
    expect(saved()?.view.wordIdx).toBe(29);
  });

  it('пауза пишет, если позиция сдвигалась; повторная пауза на том же месте — нет', async () => {
    reader();
    await settle();
    space();
    readTo(3); // ordinal 3 = w4
    expect(progressWrites()).toBe(0);

    space(); // pause → ВХОД в stopped + сдвиг ⇒ запись
    expect(progressWrites()).toBe(1);
    expect(saved()?.view).toEqual({ sectionIdx: 0, blockIdx: 0, wordIdx: 3 });

    space(); // resume
    space(); // pause на ТОМ ЖЕ слове ⇒ движение отсутствовало — не пишем
    expect(progressWrites()).toBe(1);
  });

  it('шаги вглубь paused молчат (нет входа в stopped-состояние)', async () => {
    reader();
    await settle();
    space();
    readTo(3);
    space(); // pause → 1 запись (wordIdx 3)
    expect(progressWrites()).toBe(1);

    key('ArrowRight'); // ordinal 4, уже paused → не пишем
    key('ArrowRight');
    key('ArrowLeft');
    expect(progressWrites()).toBe(1);
    expect(stageWord()).toBe('w5');
    expect(saved()?.view.wordIdx).toBe(3);
  });

  it('живой wpm (±25) попадает в сохранённый прогресс', async () => {
    reader();
    await settle();
    space();
    readTo(3);
    key('ArrowUp');
    key('ArrowUp'); // 550
    expect(screen.getByTestId('wpm-badge').textContent).toBe('550 WPM');
    space(); // pause → запись со СВЕЖИМ wpm
    expect(saved()?.wpm).toBe(550);
    expect(saved()?.view.wordIdx).toBe(3);
  });

  it('unmount на 10-м слове оставляет в store именно 10-е', async () => {
    const { unmount } = reader();
    await settle();
    space();
    readTo(10);
    unmount();
    expect(saved()?.view.wordIdx).toBe(10);
  });

  // ── Min-1 (review task-1112): «сейв на вход в стоп» обязан работать для
  // КАЖДОГО stopped-состояния, а не только paused. Документ короткий (9–6
  // слов), порог в 10 слов не пересекается ⇒ без await* запись молчит.

  it('вход в awaitSection пишет прогресс (раньше 10-словного порога)', async () => {
    reader(docSource({ content: MD3 }));
    await settle();
    space(); // one
    readTo(2); // three — последнее слово секции A, порог ещё не взят
    expect(progressWrites()).toBe(0);

    tick(120); // следующий шаг упирается в границу ⇒ awaitSection ⇒ запись
    expect(engineState()).toBe('awaitSection');
    expect(progressWrites()).toBe(1);
    expect(saved()?.view).toEqual({ sectionIdx: 0, blockIdx: 0, wordIdx: 2 });
  });

  // план 3.5 T3/T4 (решение №5): static в дефолте проходится насквозь —
  // остановки awaitStatic нет; сейв делает вход в awaitSection (B) на a6.
  it('static passthrough: проход таблицы не пишет wordIdx −1; сейв — на вход в awaitSection', async () => {
    reader(docSource({ content: MDSTATIC }));
    await settle();
    space(); // a1
    readTo(5); // a6 — последнее слово перед код-блоком
    expect(progressWrites()).toBe(0);

    tick(120); // static перешагнут → граница B ⇒ awaitStatic НЕ наступил
    expect(engineState()).not.toBe('awaitStatic');
    expect(engineState()).toBe('awaitSection');
    expect(progressWrites()).toBe(1);
    expect(saved()?.view).toEqual({ sectionIdx: 0, blockIdx: 0, wordIdx: 5 });
  });

  it('вход в awaitStatic пишет прогресс (static-блок ⇒ wordIdx −1) — только с staticHalt', async () => {
    saveSettings({ ...BASE, staticHalt: true });
    reader(docSource({ content: MDSTATIC }));
    await settle();
    space(); // a1
    readTo(5); // a6 — последнее слово перед код-блоком
    expect(progressWrites()).toBe(0);

    tick(120); // впереди static-карточка ⇒ awaitStatic ⇒ запись
    expect(engineState()).toBe('awaitStatic');
    expect(progressWrites()).toBe(1);
    expect(saved()?.view).toEqual({ sectionIdx: 0, blockIdx: 1, wordIdx: -1 });
  });
});

/* ─────────────────────────────── keydown ────────────────────────────────── */

describe('Reader: клавиатура', () => {
  it('Space — плей/пауза, ↑↓ — ±25 wpm, →/← — шаг словом', async () => {
    reader();
    await settle();
    expect(engineState()).toBe('idle');

    space();
    expect(engineState()).toBe('playing');
    space();
    expect(engineState()).toBe('paused');

    key('ArrowUp');
    expect(screen.getByTestId('wpm-badge').textContent).toBe('525 WPM');
    key('ArrowDown');
    key('ArrowDown');
    expect(screen.getByTestId('wpm-badge').textContent).toBe('475 WPM');

    key('ArrowRight');
    expect(stageWord()).toBe('w2');
    key('ArrowLeft');
    expect(stageWord()).toBe('w1');
  });

  it('r / R / к / ь — перечитать раздел с первого слова', async () => {
    reader();
    await settle();
    space();
    readTo(4);
    expect(stageWord()).toBe('w5');
    for (const k of ['r', 'R', 'к', 'ь']) {
      readTo(6);
      key(k);
      expect(stageWord(), k).toBe('w1');
      space(); // снова играем для следующего витка
    }
  });

  it('Space на экране «конец» перечитывает документ с первого слова', async () => {
    reader();
    await settle();
    space();
    readTo(29);
    tick(120);
    expect(engineState()).toBe('done');
    space();
    expect(engineState()).toBe('playing');
    expect(stageWord()).toBe('w1');
  });

  // carried minor (ledger, review task-1112): «␣ — заново» на end-card должен
  // читать с ИСТИННОГО начала, даже если сеанс начинался с resume-позиции.
  it('после resume «Space — заново» с конца стартует с истинного начала, а не с resume-слова', async () => {
    reader();
    seedProgress({ sectionIdx: 0, blockIdx: 0, wordIdx: 25 });
    await settle();
    fireEvent.click(screen.getByTestId('resume-continue'));
    await settle();
    expect(stageWord()).toBe('w26'); // сеанс resumed с сохранённой позиции

    space(); // play
    tick(5000); // 5 оставшихся слов + done (300 + 4·120 + 120 ≪ 5000)
    expect(engineState()).toBe('done');

    space(); // «заново»
    expect(engineState()).toBe('playing');
    expect(stageWord()).toBe('w1');
  });

  it('ГАРД 1: панель настроек открыта (data-panel-open) → хоткеи игнорируются', async () => {
    reader();
    await settle();
    expect(engineState()).toBe('idle');
    fireEvent.click(screen.getByTestId('settings-toggle'));
    expect(screen.getByTestId('chrome').getAttribute('data-panel-open')).toBe('true');

    space();
    key('ArrowUp');
    key('ArrowRight');
    key('r');

    expect(engineState()).toBe('idle');
    expect(screen.getByTestId('wpm-badge').textContent).toBe('500 WPM');

    fireEvent.click(screen.getByTestId('panel-close'));
    space();
    expect(engineState()).toBe('playing');
  });

  // I-2 (final review): гард по кнопке обязан глушить ТОЛЬКО Space/Enter —
  // их сама кнопка активирует. ←/→/↑/↓/R наFocused button раньше молча пропадали:
  // клик по ▶ оставлял фокус на <button>, и дальше стрелки не работали вообще.
  it('ГАРД 2: input/select/textarea → молчат все клавиши; button → только Space/Enter', async () => {
    reader();
    await settle();
    const made: Element[] = [];
    for (const tag of ['input', 'select', 'textarea', 'button']) {
      const el = document.createElement(tag);
      document.body.appendChild(el);
      made.push(el);
      fireEvent.keyDown(el, { code: 'Space', key: ' ' });
      fireEvent.keyDown(el, { key: 'Enter' });
      if (tag === 'input') {
        // поля: стрелки и r тоже наши — но гард их не отдаёт наверх
        fireEvent.keyDown(el, { key: 'ArrowUp' });
        fireEvent.keyDown(el, { key: 'ArrowRight' });
        fireEvent.keyDown(el, { key: 'r' });
      }
    }
    expect(engineState()).toBe('idle');
    expect(screen.getByTestId('wpm-badge').textContent).toBe('500 WPM');
    made.forEach((el) => el.remove());

    space();
    expect(engineState()).toBe('playing');
  });

  it('I-2: фокус на кнопке → ↑/↓/→/←/R РАБОТАЮТ (не глотаются гардом)', async () => {
    reader();
    await settle();
    const btn = document.createElement('button');
    document.body.appendChild(btn);
    btn.focus();
    // ВАЖНО: события шлём НА КНОПКУ (e.target === button), а не на window:
    // иначе тест проверяет не гард, а просто хоткей (мутационная проверка это и вскрыла).
    const onBtn = (k: string): void => {
      fireEvent.keyDown(btn, { key: k });
    };

    onBtn('ArrowUp'); // +25 wpm
    expect(screen.getByTestId('wpm-badge').textContent).toBe('525 WPM');
    onBtn('ArrowDown');
    onBtn('ArrowDown');
    expect(screen.getByTestId('wpm-badge').textContent).toBe('475 WPM');
    expect(engineState()).toBe('idle');
    // polish task 5: шаг из idle показывает ПЕРВОЕ слово (раньше pos={0,0,0}
    // «перешагивал» его и старт с → уводил сразу на второе).
    onBtn('ArrowRight');
    expect(engineState()).toBe('paused');
    expect(stageWord()).toBe('w1');
    onBtn('ArrowLeft'); // и назад — тоже наше; за первым словом stepBack no-op
    expect(engineState()).toBe('paused');
    expect(stageWord()).toBe('w1');
    onBtn('r'); // restartSection — не исключение
    expect(engineState()).toBe('paused');
    btn.remove();
  });

  it('I-2: фокус на ▶ и ArrowRight → engine.stepForward (не no-op)', async () => {
    const spy = vi.spyOn(RsvpEngine.prototype, 'stepForward');
    reader();
    await settle();
    const play = screen.getByTestId('play-toggle') as HTMLButtonElement;
    play.focus();
    expect(document.activeElement).toBe(play); // Chrome blur-ит ПОСЛЕ клика, focus() сам — нет
    fireEvent.keyDown(play, { key: 'ArrowRight' });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('I-2: Space на focused button НЕ удваивается (глобальный обработчик молчит)', async () => {
    reader();
    await settle();
    const btn = document.createElement('button');
    document.body.appendChild(btn);
    btn.focus();
    fireEvent.keyDown(btn, { code: 'Space', key: ' ' });
    expect(engineState()).toBe('idle');
    btn.remove();
  });

  it('повтор зажатой клавиши (e.repeat) не спамит toggle', async () => {
    reader();
    await settle();
    space();
    expect(engineState()).toBe('playing');
    fireEvent.keyDown(window, { code: 'Space', key: ' ', repeat: true });
    expect(engineState()).toBe('playing');
  });

  it('Space/стрелки берут preventDefault (не скроллят страницу), r — нет', async () => {
    reader();
    await settle();
    const fire = (init: KeyboardEventInit): boolean => {
      const ev = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
      act(() => {
        window.dispatchEvent(ev);
      });
      return ev.defaultPrevented;
    };
    expect(fire({ code: 'Space', key: ' ' })).toBe(true);
    expect(fire({ key: 'ArrowUp' })).toBe(true);
    expect(fire({ key: 'ArrowDown' })).toBe(true);
    expect(fire({ key: 'ArrowRight' })).toBe(true);
    expect(fire({ key: 'ArrowLeft' })).toBe(true);
    expect(fire({ key: 'r' })).toBe(false);
  });

  it('клик по сцене = toggle (prototype stage.onclick)', async () => {
    reader();
    await settle();
    fireEvent.click(document.querySelector('.stage')!);
    expect(engineState()).toBe('playing');
  });
});

/* ───────────────────────────── mtime-баннер ─────────────────────────────── */

describe('Reader: mtime-баннер', () => {
  it('опрос каждые 5 с; смена mtimeMs → баннер, текущее чтение не ломается', async () => {
    const src = docSource();
    reader(src);
    await settle();
    expect(src.calls()).toBe(1);

    tick(MTIME_POLL_MS);
    await settle();
    expect(src.calls()).toBe(2);
    expect(screen.queryByTestId('mtime-banner')).toBeNull();

    src.state.mtimeMs = 2000;
    src.state.content = MD30X;
    tick(MTIME_POLL_MS);
    await settle();
    expect(screen.getByTestId('mtime-banner').textContent).toContain('файл изменён — перезагрузить?');
    // чтение не сломано: движок на прежнем контенте
    space();
    expect(stageWord()).toBe('w1');
    key('ArrowRight');
    expect(stageWord()).toBe('w2');
  });

  it('опрос ходит на /api/stat, а не на /api/doc (review I-1): контент не тянется', async () => {
    const src = docSource();
    reader(src);
    await settle();
    expect(src.docCalls()).toBe(1);
    expect(src.statCalls()).toBe(0);

    tick(MTIME_POLL_MS * 3);
    await settle();
    expect(src.statCalls()).toBe(3); // три «как жив файл?»
    expect(src.docCalls()).toBe(1); // …ни одно не потянуло тело файла
    expect(String(mockFetch(src.fetchImpl).at(-1)![0])).toContain('/api/stat?path=');
  });

  it('«Оставить» скрывает баннер до СЛЕДУЮЩЕГО изменения', async () => {
    const src = docSource();
    reader(src);
    await settle();
    src.state.mtimeMs = 2000;
    tick(MTIME_POLL_MS);
    await settle();
    expect(screen.getByTestId('mtime-banner')).toBeTruthy();

    fireEvent.click(screen.getByTestId('mtime-keep'));
    expect(screen.queryByTestId('mtime-banner')).toBeNull();

    tick(MTIME_POLL_MS * 3);
    await settle();
    expect(screen.queryByTestId('mtime-banner')).toBeNull(); // то же изменение — молчим

    src.state.mtimeMs = 3000;
    tick(MTIME_POLL_MS);
    await settle();
    expect(screen.getByTestId('mtime-banner')).toBeTruthy();
  });

  it('«Перезагрузить» → re-fetch + новая программа + позиция сброшена', async () => {
    const src = docSource();
    reader(src);
    await settle();
    space();
    readTo(4);
    expect(stageWord()).toBe('w5');

    src.state.mtimeMs = 2000;
    src.state.content = MD30X;
    tick(MTIME_POLL_MS);
    await settle();
    const before = src.calls();
    fireEvent.click(screen.getByTestId('mtime-reload'));
    await settle();
    expect(src.calls()).toBeGreaterThan(before);
    expect(screen.queryByTestId('mtime-banner')).toBeNull();

    space();
    expect(stageWord()).toBe('x1'); // новая программа, позиция с нуля
    // спасённый прогресс (mtimeMs 1000) новому файлу не подхож → не resume
    expect(screen.queryByTestId('resume-card')).toBeNull();

    tick(MTIME_POLL_MS * 2);
    await settle();
    expect(screen.queryByTestId('mtime-banner')).toBeNull(); // baseline обновлён
  });

  it('скрытая вкладка: опрос снят, на возврат — немедленная проверка', async () => {
    const src = docSource();
    reader(src);
    await settle();
    expect(src.calls()).toBe(1);

    let hidden = true;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    tick(MTIME_POLL_MS * 4);
    await settle();
    expect(src.calls()).toBe(1); // ни одного опроса, пока скрыто

    hidden = false;
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await settle();
    expect(src.calls()).toBe(2); // проверились сразу
    tick(MTIME_POLL_MS);
    await settle();
    expect(src.calls()).toBe(3); // и продолжили по расписанию
  });

  it('после unmount опроса нет', async () => {
    const src = docSource();
    const { unmount } = reader(src);
    await settle();
    unmount();
    const before = src.calls();
    tick(MTIME_POLL_MS * 3);
    await settle();
    expect(src.calls()).toBe(before);
  });

  it('битый ответ опроса (404) не рвёт чтение', async () => {
    const src = docSource();
    reader(src);
    await settle();
    src.state.error = 'missing';
    src.state.status = 404;
    tick(MTIME_POLL_MS);
    await settle();
    expect(screen.queryByTestId('mtime-banner')).toBeNull();
    expect(screen.queryByTestId('reader-error')).toBeNull();
    expect(screen.getByTestId('chrome')).toBeTruthy();
  });
});

/* ─────────────── план 3.5 T4: табы «Контент/Ссылки», end-card, ghost ─────── */

const MDLINKS =
  '# A\n\nsee [Sample](https://reader.example.com)\n\n# B\n\nmore [two](https://two.example.com)\n\n# C\n\ntail\n';

describe('Reader: табы Контент/Ссылки (plan 3.5 T4)', () => {
  /** дочитать MDSTATIC (a6 + code) до первого слова B: static уже пройден */
  async function pastStatic(): Promise<void> {
    reader(docSource({ content: MDSTATIC }));
    await settle();
    space(); // a1
    readTo(5); // a6
    tick(120); // static pass-through → граница B (awaitSection)
    tick(3000); // countdown → b1 (boost 300)
  }

  it('staticPass → unread-бейдж на «Контенте»; открытие таба гасит бейдж и рендерит html', async () => {
    await pastStatic();
    const badge = screen.getByTestId('tab-content-badge');
    expect(badge.textContent).toBe('1');
    expect(screen.queryByTestId('drawer-content')).toBeNull();

    fireEvent.click(screen.getByTestId('tab-content'));
    const drawer = screen.getByTestId('drawer-content');
    expect(screen.queryByTestId('tab-content-badge')).toBeNull(); // unread → read
    expect(drawer.textContent).toContain('код');
    expect(drawer.textContent).toContain('§ A');
    expect(drawer.textContent).toContain('прошли при чтении');
    expect(drawer.querySelector('.tablecard')!.textContent).toContain('code line');

    // повторный клик по активному табу — drawer закрывается, бейдж не возвращается
    fireEvent.click(screen.getByTestId('tab-content'));
    expect(screen.queryByTestId('drawer-content')).toBeNull();
    expect(screen.queryByTestId('tab-content-badge')).toBeNull();
  });

  it('← через пропущенный static → «призрачный» кадр; следующий шаг снимает его', async () => {
    await pastStatic();
    expect(stageWord()).toBe('b1');
    key('ArrowLeft'); // b1 → a6 через static → ghost
    expect(document.querySelector('.card .t')!.textContent).toBe('↦ код — в табе «Контент»');
    expect(document.querySelector('.card .n')!.textContent).toContain('→ продолжить');
    key('ArrowRight'); // следующий шаг: static перешагнут, мираж снят — карточка границы B
    expect(document.querySelector('.card .t')!.textContent).toBe('B');
    key('ArrowRight'); // ещё шаг — вход в B, миража нет
    expect(stageWord()).toBe('b1');
  });

  it('ghost НЕ пишет позицию: прогресс остаётся на словах (b1 до ←, a6 после)', async () => {
    await pastStatic();
    space(); // пауза на b1 → сейв {1,0,0}
    expect(saved()?.view).toEqual({ sectionIdx: 1, blockIdx: 0, wordIdx: 0 });
    key('ArrowLeft'); // ghost поверх a6 — позиция прогресса не −1
    expect(engineState()).toBe('paused');
    space(); // пауза→игра… позиция: сейв только на вход в stopped
    space(); // стоп на a6
    expect(saved()?.view).toEqual({ sectionIdx: 0, blockIdx: 0, wordIdx: 5 });
  });

  it('«Ссылки»: references сгруппированы по секциям с заголовками', async () => {
    reader(docSource({ content: MDLINKS }));
    await settle();
    fireEvent.click(screen.getByTestId('tab-links'));
    const drawer = screen.getByTestId('drawer-links');
    const groups = [...drawer.querySelectorAll('.drawer-group')].map((g) => g.textContent);
    expect(groups).toEqual(['§ A', '§ B']);
    const rows = [...drawer.querySelectorAll('[data-testid="link-row"]')];
    expect(rows).toHaveLength(2);
    expect(rows[0].querySelector('a')!.getAttribute('href')).toBe('https://reader.example.com');
    expect(rows[1].textContent).toContain('two');
    expect(screen.queryByTestId('tab-content-badge')).toBeNull(); // statics нет
  });

  it('end-card: «✓ документ прочитан», без «Источников», кнопка «Заново» перезапускает сеанс', async () => {
    reader();
    await settle();
    space();
    readTo(29);
    tick(120); // done
    expect(engineState()).toBe('done');
    const card = document.querySelector('.card')!;
    expect(card.textContent).toContain('✓ документ прочитан');
    expect(card.textContent).toContain('␣ — заново');
    expect(card.textContent).not.toContain('Источники');

    fireEvent.click(screen.getByTestId('endcard-restart'));
    expect(engineState()).toBe('playing'); // restart + autoplay
    expect(stageWord()).toBe('w1');
  });

  it('resume со static-позицией (wordIdx −1) → кламп к следующему слову, не awaitStatic', async () => {
    reader(docSource({ content: MDSTATIC }));
    seedProgress({ sectionIdx: 0, blockIdx: 1, wordIdx: -1 }); // статичная позиция в A
    await settle();
    fireEvent.click(screen.getByTestId('resume-continue'));
    expect(engineState()).toBe('paused');
    expect(stageWord()).toBe('b1'); // первое слово после кода — nextWordViewAfter
    expect(document.querySelector('.tablecard')).toBeNull();
  });
});

/* ───────────────────────── жизненный цикл движка ────────────────────────── */

describe('Reader: жизненный цикл', () => {
  it('unmount снимает ВСЕ таймеры (движок + опрос) — иначе suite не выходит', async () => {
    const { unmount } = reader();
    await settle();
    space();
    tick(120);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('смена settings (бюджет поля) НЕ пересобирает движок: позиция и состояние живы', async () => {
    reader();
    await settle();
    space(); // play → ordinal 0, таймер 300 мс ещё не сыгран
    expect(engineState()).toBe('playing');
    expect(stageWord()).toBe('w1');

    fireEvent.click(screen.getByTestId('settings-toggle'));
    fireEvent.change(screen.getByTestId('set-budget'), { target: { value: '7' } });
    fireEvent.click(screen.getByTestId('panel-close'));

    expect(stageWord()).toBe('w1');
    expect(engineState()).toBe('playing');
    expect(JSON.parse(localStorage.getItem('sr.settings')!).fieldBudget).toBe(7);
  });

  it('патч settings (палитра) не сбрасывает чтение: program идентичен', async () => {
    reader();
    await settle();
    space();
    readTo(6);
    expect(stageWord()).toBe('w7');
    fireEvent.click(screen.getByTestId('settings-toggle'));
    fireEvent.click(screen.getByTestId('set-palette-B'));
    fireEvent.click(screen.getByTestId('panel-close'));
    expect(stageWord()).toBe('w7');
    expect(engineState()).toBe('playing');
  });

  // ── review task-1112 I-3: смена boundary меняет РАЗМЕТКУ (program → другая
  // идентичность ⇒ движок пересоздаётся), но НЕ структуру: индексы
  // (section, block, word) переводятся в новую программу один-в-один, так что
  // позиция обязана сохраниться, а saved-рекорд — не откатиться назад.

  it('смена boundary на лету: движок пересобран, но сидит на том же слове', async () => {
    reader(docSource({ content: MDS6 }));
    await settle();
    space(); // играем a1
    readTo(3); // a4, всё ещё playing
    expect(engineState()).toBe('playing');
    expect(progressWrites()).toBe(0); // 4 слова — порога в 10 нет

    fireEvent.click(screen.getByTestId('settings-toggle'));
    fireEvent.change(screen.getByTestId('set-boundary'), { target: { value: 'off' } });
    fireEvent.click(screen.getByTestId('panel-close'));

    // новый движок ⇒ seek на последнее показанное слово ⇒ пауза на НЕ нуле
    expect(engineState()).toBe('paused');
    expect(stageWord()).toBe('a4');
    // сейв «на вход в stopped» + рекорд не откатился (записи до этого не было)
    expect(progressWrites()).toBe(1);
    expect(saved()?.view).toEqual({ sectionIdx: 0, blockIdx: 0, wordIdx: 3 });

    space(); // читаем ДАЛЬШЕ, а не с начала
    tick(300); // §10 boost: перепоказ a4
    expect(stageWord()).toBe('a5');
    space(); // стоп ⇒ рекорд обязан только расти
    expect(saved()?.view).toEqual({ sectionIdx: 0, blockIdx: 0, wordIdx: 4 });
  });

  it('resume + смена boundary: прогресс после resume не выбрасывается', async () => {
    reader(docSource({ content: MDS6 }));
    seedProgress({ sectionIdx: 0, blockIdx: 0, wordIdx: 3 }); // a4
    await settle();
    fireEvent.click(screen.getByTestId('resume-continue'));
    expect(stageWord()).toBe('a4');

    space();
    tick(300);
    expect(stageWord()).toBe('a5');
    tick(120);
    expect(stageWord()).toBe('a6');
    space(); // пауза ⇒ a6 записан
    expect(saved()?.view).toEqual({ sectionIdx: 0, blockIdx: 0, wordIdx: 5 });

    fireEvent.click(screen.getByTestId('settings-toggle'));
    fireEvent.change(screen.getByTestId('set-boundary'), { target: { value: 'off' } });
    fireEvent.click(screen.getByTestId('panel-close'));

    // НЕ «a4» (точка resume) и НЕ «a1»: остаёмся на a6, рекорд не откатился
    expect(stageWord()).toBe('a6');
    expect(progressWrites()).toBe(1);
    expect(saved()?.view.wordIdx).toBe(5);
  });
});

// Находка приёмки: .reader-msg/.mtime-banner были заперты min(560px,94vw) — всё,
// что центрируется в ряд с панелью (.app min(92vw,900px), см. Chrome.test), обязано
// быть одной ширины, иначе на широком вьюпорте баннер уже панели.
describe('Reader: ширина блоков в ряд с панелью', () => {
  it('CSS: reader-msg и mtime-banner — min(92vw,var(--appw,900px)), старого капа 560px нет', () => {
    expect(READER_CSS).toContain('.reader-msg{width:min(92vw,var(--appw,900px));');
    expect(READER_CSS).toContain('.mtime-banner{width:min(92vw,var(--appw,900px));');
    expect(READER_CSS).not.toContain('min(560px,94vw)');
  });
});

/* ─────────── fix-приёмка: полка табов ПОД футером + draggable card ─────────── */

describe('Reader: порядок «сцена → трек → контролы → полка внизу»', () => {
  const follows = (a: Element, b: Element): boolean =>
    (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

  it('DOM: трек прогресса идёт раньше футера, футер(.ctl) — раньше табов', async () => {
    reader();
    await settle();
    const stage = document.querySelector('.stage')!;
    const track = document.querySelector('[data-testid="progress-track"]')!;
    const ft = document.querySelector('.ft')!;
    const tabs = screen.getByTestId('section-tabs');
    expect(follows(stage, track), 'сцена → трек').toBe(true);
    expect(follows(track, ft), 'трек → футер-контролы').toBe(true);
    expect(follows(ft, tabs), 'футер → полка (табы) — полка совсем внизу').toBe(true);
    // табы — внутри карточки (полка, а не внешний блок)
    expect(document.querySelector('.app [data-testid="section-tabs"]')).toBe(tabs);
  });

  it('полоса прогресса учитывает каждое слово внутри блока, включая последнее', async () => {
    reader(docSource({ content: '# A\n\none two three four\n' }));
    await settle();
    for (const width of ['25%', '50%', '75%', '100%']) {
      key('ArrowRight');
      expect(screen.getByTestId('progress-bar').style.width).toBe(width);
    }
  });

  it('CSS-пин: полка отделена сплошным border-top var(--line) на panel-фоне', () => {
    // разделение — panel-токеном (не чёрным): читаемо на палитрах A–F
    expect(DRAWER_CSS).toContain(
      '.tabs{display:flex;gap:8px;padding:8px 14px;background:var(--panel);border-top:1px solid var(--line)}',
    );
  });
});

describe('Reader: вертикальная позиция карточки (drag за хедер)', () => {
  it('Space во время drag не начинает чтение; после pointerup — начинает', async () => {
    reader();
    await settle();
    const hd = document.querySelector('.hd')!;
    fireEvent.pointerDown(hd, { pointerId: 1, clientY: 100 });
    fireEvent.pointerMove(hd, { pointerId: 1, clientY: 180 });
    // цель — document.body, НЕ window: Chrome глотает Space на capture window,
    // глобальный хоткей Reader висит на bubble window (цель-window схлопнула бы
    // фазы в порядок регистрации, и guard не проверялся бы честно)
    fireEvent.keyDown(document.body, { code: 'Space', key: ' ' });
    expect(engineState()).toBe('idle');
    fireEvent.pointerUp(hd, { pointerId: 1 });
    fireEvent.keyDown(document.body, { code: 'Space', key: ' ' });
    expect(engineState()).toBe('playing');
  });

  it('drag коммитит cardOffset в store, владелец применяет его к карточке; dblclick — сброс', async () => {
    reader();
    await settle();
    const hd = document.querySelector('.hd')!;
    const app = document.querySelector('.app') as HTMLElement;
    expect(app.style.transform).toBe('translateY(0px)'); // дефолт — центр
    fireEvent.pointerDown(hd, { pointerId: 1, clientY: 0 });
    fireEvent.pointerMove(hd, { pointerId: 1, clientY: 120 });
    fireEvent.pointerUp(hd, { pointerId: 1 });
    expect(loadSettings().cardOffset).toBe(120); // persist
    expect(app.style.transform).toBe('translateY(120px)'); // base-владение: проп вернулся
    fireEvent.doubleClick(hd);
    expect(loadSettings().cardOffset).toBe(0);
    expect(app.style.transform).toBe('translateY(0px)');
  });
});

// ── план 4 T5: SPA-режим адаптирования ──────────────────────────────────────

describe('stripAdapt — вывод из adapted-входа', () => {
  it('режет adapt=1, порядок и коды прочих параметров сохраняет', () => {
    expect(stripAdapt('#/read?file=a.md&adapt=1')).toBe('#/read?file=a.md');
    expect(stripAdapt('#/read?file=a.md&wpm=500&adapt=1')).toBe('#/read?file=a.md&wpm=500');
    expect(stripAdapt('#/read?file=a.md')).toBe('#/read?file=a.md'); // нет параметра — hash как есть
    expect(stripAdapt('#/')).toBe('#/');
  });
});

describe('Reader: adapted-режим (?adapt=1)', () => {
  it('готов (200) → читалка стартует с /api/adapted, /api/doc не тронут', async () => {
    const src = adaptSource({ adapted: [ADAPT_READY(MD30)] });
    reader(src, { adapt: true });
    await settle();
    expect(mockFetch(src.fetchImpl)[0][0]).toBe('/api/adapted?path=' + encodeURIComponent(PATH));
    expect(screen.getByTestId('chrome')).toBeTruthy();
    expect(src.docCalls()).toBe(0);
  });

  it('202 → экран «ИИ адаптирует… N/M секций», полоса растёт, поллинг 1.5с → 200 → сеанс', async () => {
    const src = adaptSource({ adapted: [ADAPTING(2, 12), ADAPTING(7, 12), ADAPT_READY()] });
    reader(src, { adapt: true });
    await settle();
    const card = screen.getByTestId('adapting-card');
    expect(card.textContent).toContain('ИИ адаптирует… 2/12');
    expect(card.getAttribute('role')).toBe('status');
    expect((screen.getByTestId('adapt-fill') as HTMLElement).style.width).toBe('17%');
    expect(screen.queryByTestId('chrome')).toBeNull();
    // /api/doc НЕ грузился, /api/stat (mtime-опрос) тоже молчит
    expect(src.docCalls()).toBe(0);
    expect(src.statCalls()).toBe(0);

    tick(ADAPT_POLL_MS - 1);
    await settle();
    expect(src.adaptedCalls()).toBe(1); // раньше 1.5 с — ни одного повтора
    tick(1);
    await settle();
    expect(src.adaptedCalls()).toBe(2);
    expect(screen.getByTestId('adapt-fill')).toBeTruthy(); // всё ещё экран прогресса
    expect((screen.getByTestId('adapt-fill') as HTMLElement).style.width).toBe('58%');

    tick(ADAPT_POLL_MS);
    await settle();
    expect(src.adaptedCalls()).toBe(3);
    expect(screen.getByTestId('chrome')).toBeTruthy();
    expect(screen.queryByTestId('adapting-card')).toBeNull();
  });

  it('unmount на экране прогресса — поллинг гаснет (ни одного запроса после размонтирования)', async () => {
    const src = adaptSource({ adapted: [ADAPTING(1, 5)] });
    const { unmount } = reader(src, { adapt: true });
    await settle();
    expect(src.adaptedCalls()).toBe(1);
    unmount();
    tick(ADAPT_POLL_MS * 5);
    await settle();
    expect(src.adaptedCalls()).toBe(1);
  });

  it('кнопка «Читать оригинал» на экране прогресса — replace hash без adapt (не location.hash=)', async () => {
    window.location.hash = '#/read?file=' + encodeURIComponent(PATH) + '&wpm=500&adapt=1';
    const before = window.history.length;
    const src = adaptSource({ adapted: [ADAPTING(1, 5)] });
    reader(src, { adapt: true });
    await settle();
    fireEvent.click(screen.getByTestId('adapting-original'));
    expect(window.location.hash).toBe('#/read?file=' + encodeURIComponent(PATH) + '&wpm=500');
    expect(window.history.length).toBe(before); // replace, а не push
  });

  it('adapt-режим: 500 adapt_failed → плашка с detail, «Повторить» посылает один POST, затем поллит GET', async () => {
    const src = adaptSource({
      adapted: [
        { status: 500, body: { error: 'adapt_failed', detail: 'gateway timeout' } },
        ADAPTING(0, 1),
        ADAPT_READY(),
      ],
    });
    reader(src, { adapt: true });
    await settle();
    const plate = screen.getByTestId('adapt-failed');
    expect(plate.textContent).toContain('gateway timeout');
    expect(src.adaptedCalls()).toBe(1);

    fireEvent.click(screen.getByTestId('adapt-retry'));
    await settle();
    const path = encodeURIComponent(PATH);
    expect(src.fetchImpl).toHaveBeenNthCalledWith(2, `/api/adapted/retry?path=${path}`, { method: 'POST' });
    tick(ADAPT_POLL_MS);
    await settle();
    expect(src.fetchImpl).toHaveBeenNthCalledWith(3, `/api/adapted?path=${path}`);
    expect(screen.getByTestId('chrome')).toBeTruthy();
  });

  it('adapt_failed: «Читать оригинал» — вывод из adapted-входа заменой hash', async () => {
    window.location.hash = '#/read?file=' + encodeURIComponent(PATH) + '&adapt=1';
    const src = adaptSource({
      adapted: [{ status: 500, body: { error: 'adapt_failed', detail: 'boom' } }],
    });
    reader(src, { adapt: true });
    await settle();
    fireEvent.click(screen.getByTestId('adapt-original'));
    expect(window.location.hash).toBe('#/read?file=' + encodeURIComponent(PATH));
  });

  it('503 no_llm_config → плашка «gateway не настроен» + авто-чтение /api/doc, баннера нет', async () => {
    const src = adaptSource({
      adapted: [{ status: 503, body: { error: 'no_llm_config' } }],
      docBody: { path: PATH, mtimeMs: 1000, size: MD30.length, content: MD30 },
    });
    reader(src, { adapt: true });
    await settle();
    expect(screen.getByTestId('nollm-plate').textContent).toContain('gateway не настроен');
    expect(screen.getByTestId('nollm-plate').textContent).toContain('SR_LLM_KEY/config.json');
    expect(src.docCalls()).toBe(1);
    expect(screen.getByTestId('chrome')).toBeTruthy();
    expect(screen.queryByTestId('adapt-banner')).toBeNull(); // возвращаться некуда — adapted-текста нет
  });

  it('404 missing → обычная error-card («демон/файл»), без адаптированных плавок', async () => {
    const src = adaptSource({ adapted: [{ status: 404, body: { error: 'missing' } }] });
    reader(src, { adapt: true });
    await settle();
    expect(screen.getByTestId('reader-error').textContent).toContain('файл не найден');
    expect(screen.queryByTestId('adapt-failed')).toBeNull();
    expect(screen.queryByTestId('nollm-plate')).toBeNull();
  });

  it('ready → баннер под хедером «⚙ …пересказан ИИ… · оригинал»; клик → /api/doc, «читаете оригинал», обратно без сети', async () => {
    const src = adaptSource({
      adapted: [ADAPT_READY(MD30X)],
      docBody: { path: PATH, mtimeMs: 1000, size: MD30.length, content: MD30 },
    });
    reader(src, { adapt: true });
    await settle();
    const banner = screen.getByTestId('adapt-banner');
    expect(banner.textContent).toContain('пересказан ИИ');
    expect(banner.textContent).toContain('проверяйте факты');

    fireEvent.click(screen.getByTestId('banner-original'));
    await settle();
    expect(src.docCalls()).toBe(1);
    expect(screen.getByTestId('adapt-banner').textContent).toContain('читаете оригинал');
    // сеанс пересоздан на оригинальную программу — читаем то же слово, что MD30, не MD30X
    space();
    expect(stageWord()).toBe('w1');

    fireEvent.click(screen.getByTestId('banner-adapted'));
    await settle();
    expect(screen.getByTestId('adapt-banner').textContent).toContain('пересказан ИИ');
    expect(src.docCalls()).toBe(1); // оригинал закэширован — повторной сети нет
    space();
    expect(stageWord()).toBe('x1');
  });

  it('adapted-программа: stage читает адаптированный текст', async () => {
    const src = adaptSource({ adapted: [ADAPT_READY(MD30X)] });
    reader(src, { adapt: true });
    await settle();
    space();
    expect(stageWord()).toBe('x1'); // MD30X, а не MD30
  });

  it('mtime-опрос выключен в adapted-входе (синтетический mtime=0 не рождал бы баннер)', async () => {
    const src = adaptSource({ adapted: [ADAPT_READY()] });
    reader(src, { adapt: true });
    await settle();
    tick(MTIME_POLL_MS * 3);
    await settle();
    expect(src.statCalls()).toBe(0);
    expect(screen.queryByTestId('mtime-banner')).toBeNull();
  });

  it('прогресс-сейвы у варианта свой ключ: adapted пишет #adapted, оригинал не трогает', async () => {
    const src = adaptSource({ adapted: [ADAPT_READY(MD30)] });
    reader(src, { adapt: true });
    await settle();
    space();
    readTo(SAVE_EVERY_WORDS); // 10 показанных слов → сейв
    expect(loadProgress(PATH)).toBeNull(); // original-ключ не тронут
    const rec = loadProgress(PATH, 'adapted');
    expect(rec).not.toBeNull();
    expect(rec!.view.wordIdx).toBe(SAVE_EVERY_WORDS);
    // adapted-сейвы идут под #adapted-ключом
    expect(writes.filter((k) => k === progressKey(PATH, 'adapted')).length).toBeGreaterThan(0);
    expect(writes.filter((k) => k === progressKey(PATH)).length).toBe(0);
  });

  it('resume: adapted-запись продолживает с своей позиции, original-запись ей не мешает', async () => {
    realSetItem(
      progressKey(PATH, 'adapted'),
      serializeProgress({
        path: PATH,
        mtimeMs: 0,
        view: { sectionIdx: 0, blockIdx: 0, wordIdx: 7 },
        wpm: 500,
        updatedAt: '2026-11-09T00:00:00.000Z',
      }),
    );
    realSetItem(
      progressKey(PATH),
      serializeProgress({
        path: PATH,
        mtimeMs: 1000,
        view: { sectionIdx: 0, blockIdx: 0, wordIdx: 2 },
        wpm: 500,
        updatedAt: '2026-11-09T00:00:00.000Z',
      }),
    );
    const src = adaptSource({ adapted: [ADAPT_READY(MD30)] });
    reader(src, { adapt: true });
    await settle();
    expect(screen.getByTestId('resume-text').textContent).toContain('слово 8'); // wordIdx 7
    fireEvent.click(screen.getByTestId('resume-continue'));
    expect(stageWord()).toBe('w8');
  });

  it('смена file в adapted-режиме перезапускает цикл на новый путь', async () => {
    const src = adaptSource({ adapted: [ADAPT_READY()] });
    const { rerender } = reader(src, { adapt: true });
    await settle();
    rerender(<Reader file={OTHER} fetchImpl={src.fetchImpl} adapt />);
    await settle();
    expect(String(mockFetch(src.fetchImpl).at(-1)![0])).toBe(
      '/api/adapted?path=' + encodeURIComponent(OTHER),
    );
  });
});

/* ─────── приёмка 2026-11-14 B/C: таб «Главы» + живучесть открытой полки ─────── */

describe('Reader: таб «Главы» (приёмка B)', () => {
  it('DOM-порядок табов: Контент | Главы | Ссылки', async () => {
    reader();
    await settle();
    const ids = [...screen.getByTestId('section-tabs').querySelectorAll('button')].map((b) => b.getAttribute('data-testid'));
    expect(ids).toEqual(['tab-content', 'tab-sections', 'tab-links']);
  });

  it('клик по главе — engine.seek: пауза на первом слове секции, § N подсвечена', async () => {
    reader(docSource({ content: MD3 }));
    await settle();
    fireEvent.click(screen.getByTestId('tab-sections'));
    const rows = [...screen.getByTestId('drawer-sections').querySelectorAll('[data-testid="section-row"]')];
    expect(rows).toHaveLength(3);
    expect(rows[1].textContent).toContain('§ 2 — B');
    expect(rows[1].textContent).toContain('3 сл.');

    fireEvent.click(rows[1]); // → первый слог секции B, НЕ autoplay
    expect(engineState()).toBe('paused');
    expect(stageWord()).toBe('red');
    expect(screen.getByTestId('chrome-count').textContent).toContain('§ 2/3');
    const active = [...screen.getByTestId('drawer-sections').querySelectorAll('[data-state="active"]')];
    expect(active).toHaveLength(1);
    expect(active[0].textContent).toContain('§ 2 — B');
    expect(active[0].querySelector('.mark')!.textContent).toBe('▶');
    // пройденные (index < активной) — ✓
    expect(active[0].previousElementSibling!.getAttribute('data-state')).toBe('read');
  });
});

describe('Reader: открытая полка переживает перезапуск сеанса (приёмка C)', () => {
  it('drawer открыт → «␣ — заново» с конца: таб остаётся открытым, счётчик не наследуется', async () => {
    reader();
    await settle();
    fireEvent.click(screen.getByTestId('tab-links'));
    expect(screen.getByTestId('drawer-links')).toBeTruthy();

    space(); // play
    readTo(29);
    tick(120); // done
    expect(engineState()).toBe('done');
    space(); // «заново» → Session пересоздаётся (epoch) с autoplay
    expect(engineState()).toBe('playing');
    expect(stageWord()).toBe('w1');
    // полка была открыта ДО перемонта — обязана остаться открытой
    expect(screen.getByTestId('drawer-links')).toBeTruthy();
    expect(screen.getByTestId('tab-links').className).toContain('open');
  });

  it('«Контент» открыт → mtime-reload: drawer живёт, бейдж пересчитан по новому сеансу', async () => {
    const src = docSource({ content: MDSTATIC });
    reader(src);
    await settle();
    space(); // a1
    readTo(5); // a6 → staticPass (unread = 1)
    tick(120);
    fireEvent.click(screen.getByTestId('tab-content')); // unread → read, drawer открыт
    expect(screen.getByTestId('drawer-content')).toBeTruthy();
    expect(screen.queryByTestId('tab-content-badge')).toBeNull();

    // файл изменился → «Перезагрузить»: Session пересоздаётся (nonce)
    src.state.mtimeMs = 2000;
    tick(MTIME_POLL_MS);
    await settle();
    fireEvent.click(screen.getByTestId('mtime-reload'));
    await settle();
    expect(screen.getByTestId('drawer-content')).toBeTruthy(); // полка не схлопнулась
    // новый сеанс: statics пуст, бейдж не наследуется от старого
    expect(screen.queryByTestId('tab-content-badge')).toBeNull();
  });
});
