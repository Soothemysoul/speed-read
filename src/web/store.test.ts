import { describe, expect, it, beforeEach, vi } from 'vitest';
import { MIN_WPM as CLI_MIN_WPM, MAX_WPM as CLI_MAX_WPM } from '../cli/index.ts';
import { buildReadingProgram } from '../core/buildProgram.ts';
import { RsvpEngine, clampWpm } from '../core/engine.ts';
import type { ReadingProgram } from '../core/types.ts';
import {
  DEFAULT_SETTINGS,
  SETTINGS_KEY,
  FIELD_BUDGET_MIN,
  FIELD_BUDGET_MAX,
  FIT_FLOOR_MIN,
  FIT_FLOOR_MAX,
  UI_SCALE_MIN,
  UI_SCALE_MAX,
  PAUSE_SCALE_MIN,
  PAUSE_SCALE_MAX,
  PANEL_WIDTH_MIN,
  PANEL_WIDTH_MAX,
  STAGE_HEIGHT_MIN,
  STAGE_HEIGHT_MAX,
  PRESET_NAME_MAX,
  clampUiScale,
  clampPauseScale,
  clampPanelWidth,
  clampStageHeight,
  CARD_OFFSET_MAX,
  clampCardOffset,
  MIN_WPM,
  MAX_WPM,
  FONT_SCALE_MIN,
  FONT_SCALE_MAX,
  PROGRESS_MAX_KEYS,
  clearProgress,
  loadProgress,
  loadSettings,
  programCounts,
  progressKey,
  saveProgress,
  saveSettings,
  type ProgramCounts,
  type Settings,
} from './store.ts';
import { serializeProgress } from '../core/progress.ts';

/**
 * Store settings/progress поверх localStorage (spec §2.3, ledger T11a/b):
 * клампы view границами программы, «-1 только для static», deep-compare с
 * последним сохранённым (не пишем идент), валидация настроек с fallback.
 */

beforeEach(() => localStorage.clear());

describe('settings', () => {
  it('клиенты wpm-диапазона совпадают с CLI (одна правда spec §4)', () => {
    expect(MIN_WPM).toBe(CLI_MIN_WPM);
    expect(MAX_WPM).toBe(CLI_MAX_WPM);
  });

  // polish task 7: дефолт лежит на сетке clampWpm (snap 25). 420 клампится в 425,
  // значит «дефолт 420» в store был числом, которое движок никогда не принимает.
  // plan 3.5 T3: + fieldBudget/fitFloor/stageHeight/theater/staticHalt (решение №10).
  // §11 п. 1 (приёмка 2026-11-12): + orpRule (дефолт 'third'), п. 14: + stageGuides ('rails').
  // Приёмка 2026-11-13: + uiScale/pauseScale/panelWidth/presets; orpRule остаётся в
  // store (дефолт 'third'), но селектор из панели убран; stageHeight — свободный
  // 130..500 вместо allowlist.
  it('default — {425, all, true, A, 36, 6, 24, 190, theater, no-halt, cardOffset 0, third, rails, ×1, ×1, 900, []}', () => {
    expect(DEFAULT_SETTINGS).toEqual({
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
    });
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it('guard: 420 недостижим (кламп по сетке 25) — не «чинить» обратно молча', () => {
    expect(clampWpm(420)).toBe(425);
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, wpm: 420 }));
    expect(loadSettings().wpm).toBe(425); // и из хранилища 420 клампится в 425
  });

  it('round-trip через sr.settings', () => {
    saveSettings({ ...DEFAULT_SETTINGS, wpm: 550, palette: 'C' });
    expect(localStorage.getItem(SETTINGS_KEY)).toContain('"wpm":550');
    expect(loadSettings()).toEqual({ ...DEFAULT_SETTINGS, wpm: 550, palette: 'C' });
  });

  it('битый json → defaults', () => {
    localStorage.setItem(SETTINGS_KEY, '{oops');
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it('пустое хранилище/не-объект → defaults', () => {
    localStorage.setItem(SETTINGS_KEY, '42');
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it('валидация по field: битое поле → default этого поля, остальные живы', () => {
    localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({
        wpm: 500, // ok
        boundary: 'h9', // мусор
        autoTiming: 'yes', // не boolean
        palette: 'Z', // нет такой палитры
        fontScale: 1e9, // за пределами
        fieldBudget: 2, // за пределами 4..8
        fitFloor: 'big', // не число
        stageHeight: 'high', // не число (числовые входы теперь клампятся, а не дефолтятся)
        theater: 'yes', // не boolean
        staticHalt: 1, // не boolean
        cardOffset: 'далеко' as unknown as number, // не число
        orpRule: 'middle', // нет такого правила (§11 п. 1)
        stageGuides: 'крест', // нет такого вида направляющих (§11 п. 14)
      }),
    );
    expect(loadSettings()).toEqual({
      wpm: 500,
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
    });
  });

  // fix-приёмка (перетаскивание карточки): вертикальный offset от центра.
  // Живая приёмка 2026-11-14: CARD_OFFSET_MAX (1200px) — жёсткий ПОТОЛОК ВАЛИДАЦИИ
  // от мусора в хранилище, а не лимит drag: реальный предел считает Chrome по месту
  // из свободного места (containerH − cardH)/2 (см. Chrome.tsx). store — последний
  // рубеж: offset крупнее любого экрана в хранилище не приживается.
  it('cardOffset: clamp ±1200 (жёсткий потолок), round, persist; не-число → default 0', () => {
    expect(CARD_OFFSET_MAX).toBe(1200);
    expect(clampCardOffset(0)).toBe(0);
    expect(clampCardOffset(-120)).toBe(-120);
    expect(clampCardOffset(1200)).toBe(1200);
    expect(clampCardOffset(1201)).toBe(1200);
    expect(clampCardOffset(-1500)).toBe(-1200);
    expect(clampCardOffset(457.6)).toBe(458);
    expect(clampCardOffset(12.4)).toBe(12); // round, а не «в ноль»
    expect(clampCardOffset(NaN)).toBe(0);
    for (const ok of [-CARD_OFFSET_MAX, 0, CARD_OFFSET_MAX]) {
      saveSettings({ ...DEFAULT_SETTINGS, cardOffset: ok });
      expect(loadSettings().cardOffset, `cardOffset=${ok}`).toBe(ok);
    }
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, cardOffset: 9999 }));
    expect(loadSettings().cardOffset).toBe(CARD_OFFSET_MAX); // из хранилища — клампится, а не сбрасывается
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, cardOffset: -9999 }));
    expect(loadSettings().cardOffset).toBe(-CARD_OFFSET_MAX);
    for (const bad of ['x', null, true, NaN, Infinity]) {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, cardOffset: bad }));
      expect(loadSettings().cardOffset, `cardOffset=${String(bad)}`).toBe(0);
    }
  });

  it('wpm: не-целое/вне 50–1200 → default; границы валидны', () => {
    for (const bad of [49, 1201, 420.5, -1, 'x' as unknown as number]) {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, wpm: bad }));
      expect(loadSettings().wpm, `wpm=${String(bad)}`).toBe(DEFAULT_SETTINGS.wpm);
    }
    for (const ok of [MIN_WPM, MAX_WPM]) {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, wpm: ok }));
      expect(loadSettings().wpm).toBe(ok);
    }
  });

  it('fontScale: границы валидны, за границами и дробное → default', () => {
    for (const ok of [FONT_SCALE_MIN, 36, FONT_SCALE_MAX]) {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, fontScale: ok }));
      expect(loadSettings().fontScale).toBe(ok);
    }
    for (const bad of [FONT_SCALE_MIN - 1, FONT_SCALE_MAX + 1, 30.5]) {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, fontScale: bad }));
      expect(loadSettings().fontScale, `fontScale=${bad}`).toBe(DEFAULT_SETTINGS.fontScale);
    }
  });

  // plan 3.5 T3 (решение №10): новые настройки сцены/режима. Валидация — образцом
  // fontScale: вне диапазона / нецелое / не-boolean → default этого поля.
  it('fieldBudget 4..8, fitFloor 20..30: границы валидны, мусор → default', () => {
    for (const ok of [4, 6, 8]) {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, fieldBudget: ok }));
      expect(loadSettings().fieldBudget).toBe(ok);
    }
    for (const bad of [3, 9, 6.5, 'x' as unknown as number, null as unknown as number]) {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, fieldBudget: bad }));
      expect(loadSettings().fieldBudget, `fieldBudget=${String(bad)}`).toBe(6);
    }
    for (const ok of [20, 24, 30]) {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, fitFloor: ok }));
      expect(loadSettings().fitFloor).toBe(ok);
    }
    for (const bad of [19, 31, 24.5, '24' as unknown as number]) {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, fitFloor: bad }));
      expect(loadSettings().fitFloor, `fitFloor=${String(bad)}`).toBe(24);
    }
    expect(FIELD_BUDGET_MIN).toBe(4);
    expect(FIELD_BUDGET_MAX).toBe(8);
    expect(FIT_FLOOR_MIN).toBe(20);
    expect(FIT_FLOOR_MAX).toBe(30);
  });

  // приёмка 2026-11-13: stageHeight — свободный слайдер 130..500, store клампит
  // (вместо allowlist 130/190/230); старые значения валидны (обратная совместимость).
  it('stageHeight — free clamp 130..500; theater/staticHalt — только boolean', () => {
    expect([STAGE_HEIGHT_MIN, STAGE_HEIGHT_MAX]).toEqual([130, 500]);
    for (const ok of [130, 190, 230, 200, 375, 500]) {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, stageHeight: ok }));
      expect(loadSettings().stageHeight).toBe(ok);
    }
    expect(clampStageHeight(520)).toBe(500);
    expect(clampStageHeight(100)).toBe(130);
    expect(clampStageHeight(195.6)).toBe(196); // round
    expect(clampStageHeight(NaN)).toBe(190); // не-число → default
    // из хранилища число клампится, а не сбрасывается (как cardOffset)
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, stageHeight: 9999 }));
    expect(loadSettings().stageHeight).toBe(500);
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, stageHeight: 40 }));
    expect(loadSettings().stageHeight).toBe(130);
    // theater дефолт on, staticHalt дефолт off — любое не-boolean → default
    for (const bad of ['yes', 1, null]) {
      localStorage.setItem(
        SETTINGS_KEY,
        JSON.stringify({ ...DEFAULT_SETTINGS, theater: bad, staticHalt: bad }),
      );
      const s = loadSettings();
      expect(s.theater, `theater=${String(bad)}`).toBe(true);
      expect(s.staticHalt, `staticHalt=${String(bad)}`).toBe(false);
    }
    localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({ ...DEFAULT_SETTINGS, theater: false, staticHalt: true }),
    );
    expect(loadSettings()).toEqual({ ...DEFAULT_SETTINGS, theater: false, staticHalt: true });
  });

  it('round-trip: все новые поля переживают save→load', () => {
    const s: Settings = {
      ...DEFAULT_SETTINGS,
      fieldBudget: 5,
      fitFloor: 28,
      stageHeight: 130,
      theater: false,
      staticHalt: true,
      cardOffset: -120,
      orpRule: 'center',
      stageGuides: 'cross',
    };
    saveSettings(s);
    expect(loadSettings()).toEqual(s);
  });

  // §11 п. 1/п. 14 (приёмка 2026-11-12): валидация по образцу boundary —
  // список легальных значений, мусор → default этого поля.
  it('orpRule: third|center легальны, мусор → third; stageGuides: rails|cross|off, мусор → rails', () => {
    for (const ok of ['third', 'center'] as const) {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, orpRule: ok }));
      expect(loadSettings().orpRule).toBe(ok);
    }
    for (const bad of ['middle', '', 1, null, true]) {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, orpRule: bad }));
      expect(loadSettings().orpRule, `orpRule=${String(bad)}`).toBe('third');
    }
    for (const ok of ['rails', 'cross', 'off'] as const) {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, stageGuides: ok }));
      expect(loadSettings().stageGuides).toBe(ok);
    }
    for (const bad of ['крест', 'none', 2, null]) {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, stageGuides: bad }));
      expect(loadSettings().stageGuides, `stageGuides=${String(bad)}`).toBe('rails');
    }
  });

  // ── приёмка 2026-11-13: uiScale / pauseScale / panelWidth / presets ──────────

  it('uiScale: clamp 0.6..2.5, default 1; round 2 decimals; мусор → 1', () => {
    expect([UI_SCALE_MIN, UI_SCALE_MAX]).toEqual([0.6, 2.5]);
    expect(DEFAULT_SETTINGS.uiScale).toBe(1);
    expect(clampUiScale(0.1)).toBe(0.6);
    expect(clampUiScale(9)).toBe(2.5);
    expect(clampUiScale(1.249)).toBe(1.25); // round 2 dec — сетка слайдера .05 живёт
    expect(clampUiScale(NaN)).toBe(1);
    expect(clampUiScale(Infinity)).toBe(1);
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, uiScale: 1.25 }));
    expect(loadSettings().uiScale).toBe(1.25);
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, uiScale: 30 }));
    expect(loadSettings().uiScale).toBe(2.5); // число → clamp, не сброс
    for (const bad of ['x', null, true, {}]) {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, uiScale: bad }));
      expect(loadSettings().uiScale, `uiScale=${String(bad)}`).toBe(1);
    }
    saveSettings({ ...DEFAULT_SETTINGS, uiScale: 0.6 });
    expect(loadSettings().uiScale).toBe(0.6);
  });

  it('pauseScale: clamp 0.5..2.0, default 1; мусор → 1', () => {
    expect([PAUSE_SCALE_MIN, PAUSE_SCALE_MAX]).toEqual([0.5, 2.0]);
    expect(DEFAULT_SETTINGS.pauseScale).toBe(1);
    expect(clampPauseScale(0.1)).toBe(0.5);
    expect(clampPauseScale(12)).toBe(2);
    expect(clampPauseScale(1.234)).toBe(1.23);
    expect(clampPauseScale(NaN)).toBe(1);
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, pauseScale: 1.5 }));
    expect(loadSettings().pauseScale).toBe(1.5);
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, pauseScale: 0 }));
    expect(loadSettings().pauseScale).toBe(0.5); // число → clamp
    for (const bad of ['полтора', null, true]) {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, pauseScale: bad }));
      expect(loadSettings().pauseScale, `pauseScale=${String(bad)}`).toBe(1);
    }
    saveSettings({ ...DEFAULT_SETTINGS, pauseScale: 0.5 });
    expect(loadSettings().pauseScale).toBe(0.5);
  });

  it('panelWidth: clamp 400..1400 int, default 900; мусор → 900', () => {
    expect([PANEL_WIDTH_MIN, PANEL_WIDTH_MAX]).toEqual([400, 1400]);
    expect(DEFAULT_SETTINGS.panelWidth).toBe(900);
    expect(clampPanelWidth(100)).toBe(400);
    expect(clampPanelWidth(9999)).toBe(1400);
    expect(clampPanelWidth(905.4)).toBe(905); // int
    expect(clampPanelWidth(NaN)).toBe(900);
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, panelWidth: 1200 }));
    expect(loadSettings().panelWidth).toBe(1200);
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, panelWidth: 200 }));
    expect(loadSettings().panelWidth).toBe(400);
    for (const bad of ['широкая', null, true]) {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, panelWidth: bad }));
      expect(loadSettings().panelWidth, `panelWidth=${String(bad)}`).toBe(900);
    }
  });

  it('presets: default []; валидация формы элемента, name ≤24, дедуп по имени (перезапись)', () => {
    expect(DEFAULT_SETTINGS.presets).toEqual([]);
    expect(PRESET_NAME_MAX).toBe(24);
    // мусор вместо массива / не-массив → []
    for (const bad of ['список', { a: 1 }, 42, null]) {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, presets: bad }));
      expect(loadSettings().presets, `presets=${String(bad)}`).toEqual([]);
    }
    const ok = { name: 'Ноут', uiScale: 0.8, stageHeight: 150, panelWidth: 700 };
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, presets: [ok] }));
    expect(loadSettings().presets).toEqual([ok]);
    // битые элементы ВЫБРОСНЫ, валидные живы; числовые поля клампятся
    localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({
        ...DEFAULT_SETTINGS,
        presets: [
          ok,
          { name: '', uiScale: 1, stageHeight: 190, panelWidth: 900 }, // пустое имя
          { name: 'x'.repeat(25), uiScale: 1, stageHeight: 190, panelWidth: 900 }, // длинное имя
          { name: 42, uiScale: 1, stageHeight: 190, panelWidth: 900 }, // не-строка
          'мусор', // не-объект
          { name: 'Кламп', uiScale: 99, stageHeight: 10, panelWidth: 'wide' }, // uiScale/stageHeight → clamp, panelWidth битый → выброс элемента
        ],
      }),
    );
    expect(loadSettings().presets).toEqual([ok]);
    // дедуп по имени: перезапись — позже в массиве ⇒ его значения, порядок — первого вхождения
    localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({
        ...DEFAULT_SETTINGS,
        presets: [
          { name: 'Дом', uiScale: 0.7, stageHeight: 140, panelWidth: 600 },
          { name: 'Офис', uiScale: 1, stageHeight: 190, panelWidth: 900 },
          { name: 'Дом', uiScale: 1.2, stageHeight: 260, panelWidth: 1100 },
        ],
      }),
    );
    expect(loadSettings().presets).toEqual([
      { name: 'Дом', uiScale: 1.2, stageHeight: 260, panelWidth: 1100 },
      { name: 'Офис', uiScale: 1, stageHeight: 190, panelWidth: 900 },
    ]);
    // round-trip через saveSettings
    saveSettings({ ...DEFAULT_SETTINGS, presets: [ok] });
    expect(loadSettings().presets).toEqual([ok]);
  });

  it('round-trip: uiScale/pauseScale/panelWidth/presets переживают save→load', () => {
    const s: Settings = {
      ...DEFAULT_SETTINGS,
      uiScale: 1.15,
      pauseScale: 0.7,
      panelWidth: 1250,
      stageHeight: 275,
      presets: [{ name: 'Вертикалка', uiScale: 0.65, stageHeight: 480, panelWidth: 430 }],
    };
    saveSettings(s);
    expect(loadSettings()).toEqual(s);
  });
});

// ── progress ────────────────────────────────────────────────────────────────

/**
 * counts: секция 0 — слова 10; секция 1 — [static, слова 5].
 */
const COUNTS: ProgramCounts = {
  sections: [{ blocks: [{ kind: 'words', words: 10 }] }, { blocks: [{ kind: 'static' }, { kind: 'words', words: 5 }] }],
};

describe('progress', () => {
  it('key — sr.progress.<encodeURIComponent(path)>', () => {
    expect(progressKey('C:\\docs\\a b.md')).toBe('sr.progress.' + encodeURIComponent('C:\\docs\\a b.md'));
  });

  it('save → load round-trip (path, mtimeMs, view, wpm, ISO updatedAt)', () => {
    const saved = saveProgress('a.md', 111.5, { sectionIdx: 0, blockIdx: 0, wordIdx: 3 }, 420, COUNTS);
    const loaded = loadProgress('a.md');
    expect(loaded).toEqual(saved);
    expect(loaded?.view).toEqual({ sectionIdx: 0, blockIdx: 0, wordIdx: 3 });
    expect(loaded?.mtimeMs).toBe(111.5);
    expect(Date.parse(loaded!.updatedAt)).not.toBeNaN();
  });

  it('клампит sectionIdx/blockIdx/wordIdx за границы программы', () => {
    const s = saveProgress('x.md', 1, { sectionIdx: 9, blockIdx: 9, wordIdx: 99 }, 420, COUNTS);
    expect(s?.view).toEqual({ sectionIdx: 1, blockIdx: 1, wordIdx: 4 });
    const n = saveProgress('x.md', 1, { sectionIdx: -3, blockIdx: -2, wordIdx: -7 }, 420, COUNTS);
    // negative в words-блок → 0; секция/блок → 0
    expect(n?.view).toEqual({ sectionIdx: 0, blockIdx: 0, wordIdx: 0 });
  });

  it('static: wordIdx −1 легален и приводится к −1; в words-блоке −1 запрещён', () => {
    const st = saveProgress('s.md', 1, { sectionIdx: 1, blockIdx: 0, wordIdx: 7 }, 420, COUNTS);
    expect(st?.view).toEqual({ sectionIdx: 1, blockIdx: 0, wordIdx: -1 }); // static: любой index → −1
    // вручную в words-блок −1: consumer duty — сохраняем 0
    const w = saveProgress('s.md', 1, { sectionIdx: 0, blockIdx: 0, wordIdx: -1 }, 420, COUNTS);
    expect(w?.view).toEqual({ sectionIdx: 0, blockIdx: 0, wordIdx: 0 });
  });

  it('wpm вне диапазона клампится к 50–1200 (иначе deserializeProgress отдаст null)', () => {
    expect(saveProgress('w.md', 1, { sectionIdx: 0, blockIdx: 0, wordIdx: 0 }, 5000, COUNTS)?.wpm).toBe(MAX_WPM);
    expect(saveProgress('w.md', 1, { sectionIdx: 0, blockIdx: 0, wordIdx: 0 }, 10, COUNTS)?.wpm).toBe(MIN_WPM);
  });

  it('deep-compare: повторная запись identical не трогает localStorage и updatedAt', () => {
    const first = saveProgress('d.md', 1, { sectionIdx: 0, blockIdx: 0, wordIdx: 2 }, 420, COUNTS);
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const second = saveProgress('d.md', 1, { sectionIdx: 0, blockIdx: 0, wordIdx: 2 }, 420, COUNTS);
    expect(setItem).not.toHaveBeenCalled();
    expect(second?.updatedAt).toBe(first?.updatedAt);
    // другое поле — пишет
    saveProgress('d.md', 1, { sectionIdx: 0, blockIdx: 0, wordIdx: 3 }, 420, COUNTS);
    expect(setItem).toHaveBeenCalledTimes(1);
    setItem.mockRestore();
  });

  it('mtime изменился — не «идент», пишет', () => {
    saveProgress('m.md', 1, { sectionIdx: 0, blockIdx: 0, wordIdx: 1 }, 420, COUNTS);
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    saveProgress('m.md', 2, { sectionIdx: 0, blockIdx: 0, wordIdx: 1 }, 420, COUNTS);
    expect(setItem).toHaveBeenCalledTimes(1);
    setItem.mockRestore();
  });

  it('loadProgress: нет ключа / битый json → null; clearProgress убирает', () => {
    expect(loadProgress('nope.md')).toBeNull();
    localStorage.setItem(progressKey('g.md'), 'нечитаемый');
    expect(loadProgress('g.md')).toBeNull();
    saveProgress('g.md', 1, { sectionIdx: 0, blockIdx: 0, wordIdx: 0 }, 420, COUNTS);
    clearProgress('g.md');
    expect(loadProgress('g.md')).toBeNull();
  });

  it('programCounts() выжимает kind/words из ReadingProgram', () => {
    const program = {
      sections: [
        { heading: null, level: 0, break: false, blocks: [{ kind: 'words', words: [{ text: 'a', pauseAfter: 1 }] }, { kind: 'static', html: '<p>x</p>' }] },
        { heading: 'H', level: 1, break: true, blocks: [] },
      ],
      references: [],
      meta: { title: 't', wordCount: 1 },
    } satisfies ReadingProgram;
    expect(programCounts(program)).toEqual({
      sections: [{ blocks: [{ kind: 'words', words: 1 }, { kind: 'static' }] }, { blocks: [] }],
    });
  });
});

// ── review R1 F1: sanitize BEFORE clamp ───────────────────────────────────────────

describe('progress: sanitize before clamp (fix R1 F1)', () => {
  it('NaN wordIdx НЕ затирает хорошую запись: write rejected, возврат — stored', () => {
    saveProgress('c.md', 1, { sectionIdx: 0, blockIdx: 0, wordIdx: 2 }, 420, COUNTS);
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const bad = saveProgress('c.md', 9, { sectionIdx: 0, blockIdx: 0, wordIdx: NaN }, 420, COUNTS);
    expect(setItem).not.toHaveBeenCalled();
    expect(bad?.view).toEqual({ sectionIdx: 0, blockIdx: 0, wordIdx: 2 }); // прежняя, mtime тоже
    expect(loadProgress('c.md')?.view.wordIdx).toBe(2);
    setItem.mockRestore();
  });

  it('нечего возвращать: rejected write без предыдущей записи → null, storage чист', () => {
    expect(saveProgress('n.md', 1, { sectionIdx: NaN, blockIdx: 0, wordIdx: 0 }, 420, COUNTS)).toBeNull();
    expect(localStorage.getItem(progressKey('n.md'))).toBeNull();
  });

  it('wpm NaN — тоже rejection (запись не трошается)', () => {
    const good = saveProgress('w.md', 1, { sectionIdx: 0, blockIdx: 0, wordIdx: 1 }, 420, COUNTS);
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const back = saveProgress('w.md', 2, { sectionIdx: 0, blockIdx: 0, wordIdx: 1 }, NaN, COUNTS);
    expect(setItem).not.toHaveBeenCalled();
    expect(back).toEqual(good);
    setItem.mockRestore();
  });

  it('finite дробные индексы floor-ятся к существующей ячейке', () => {
    const s = saveProgress('f.md', 1, { sectionIdx: 1.9, blockIdx: 1.5, wordIdx: 3.7 }, 420, COUNTS);
    expect(s?.view).toEqual({ sectionIdx: 1, blockIdx: 1, wordIdx: 3 });
    expect(s?.view.wordIdx).toBe(3); // floor(3.7), не round(4)
  });

  it('wpm переживает clampWpm (единый источник): 430 → 425 и в progress, и в settings', () => {
    expect(clampWpm(430)).toBe(425); // sanity: сам snap живёт в core/engine
    const s = saveProgress('s.md', 1, { sectionIdx: 0, blockIdx: 0, wordIdx: 1 }, 430, COUNTS);
    expect(s?.wpm).toBe(425);
    expect(loadProgress('s.md')?.wpm).toBe(425);
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, wpm: 430 }));
    expect(loadSettings().wpm).toBe(425); // M-3: хранимая и эффективная скорость не разъезжаются
  });
});

// ── review R1 F2: restorable clamps ──────────────────────────────────────────

describe('progress: clamp обязан давать RESTORABLE позицию (fix R1 F2)', () => {
  /** секции: [A(words 3), B — heading-only, блоков нет, C(words 2)] */
  const HOLLOW: ProgramCounts = {
    sections: [{ blocks: [{ kind: 'words', words: 3 }] }, { blocks: [] }, { blocks: [{ kind: 'words', words: 2 }] }],
  };

  it('пустая целевая секция: walk назад → последний блок/последнее слово предыдущей', () => {
    const s = saveProgress('h.md', 1, { sectionIdx: 1, blockIdx: 0, wordIdx: 0 }, 420, HOLLOW);
    expect(s?.view).toEqual({ sectionIdx: 0, blockIdx: 0, wordIdx: 2 });
  });

  it('пустая первая секция: назад некуда → вперёд в первый блок следующей', () => {
    const counts: ProgramCounts = {
      sections: [{ blocks: [] }, { blocks: [{ kind: 'static' }, { kind: 'words', words: 2 }] }],
    };
    const s = saveProgress('h2.md', 1, { sectionIdx: 0, blockIdx: 0, wordIdx: 0 }, 420, counts);
    expect(s?.view).toEqual({ sectionIdx: 1, blockIdx: 0, wordIdx: -1 });
  });

  it('кламп за конец тоже уходит в пустую секцию — и обязана найтись контент', () => {
    const s = saveProgress('h3.md', 1, { sectionIdx: 99, blockIdx: 0, wordIdx: 0 }, 420, {
      sections: [{ blocks: [{ kind: 'words', words: 1 }] }, { blocks: [] }],
    });
    expect(s?.view).toEqual({ sectionIdx: 0, blockIdx: 0, wordIdx: 0 });
  });

  it('контента нет вообще (одни пустые секции) → write rejected', () => {
    saveProgress('e.md', 1, { sectionIdx: 0, blockIdx: 0, wordIdx: 0 }, 420, COUNTS); // хорошая запись
    const hollow: ProgramCounts = { sections: [{ blocks: [] }, { blocks: [] }] };
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const back = saveProgress('e.md', 5, { sectionIdx: 0, blockIdx: 0, wordIdx: 0 }, 420, hollow);
    expect(setItem).not.toHaveBeenCalled();
    expect(back?.mtimeMs).toBe(1); // вернули previous, не перезаписали
    expect(saveProgress('e2.md', 1, { sectionIdx: 0, blockIdx: 0, wordIdx: 0 }, 420, { sections: [] })).toBeNull();
    setItem.mockRestore();
  });

  it('позиция с реальной программы seek-able: engine.seek встаёт, а не no-ops', () => {
    const p = buildReadingProgram('# A\n\ntext one two\n\n## B\n\n## C\n\nmore');
    const emptyIdx = p.sections.findIndex((s) => s.blocks.length === 0);
    expect(emptyIdx).toBeGreaterThan(-1); // fixture sanity: B — heading-only
    const saved = saveProgress('r.md', 1, { sectionIdx: emptyIdx, blockIdx: 0, wordIdx: 0 }, 600, programCounts(p));
    expect(saved).not.toBeNull();
    const shown: string[] = [];
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false });
    e.on((ev) => {
      if (ev.type === 'word') shown.push(ev.word.text);
    });
    e.seek(saved!.view.sectionIdx, saved!.view.blockIdx, saved!.view.wordIdx);
    expect(e.state).toBe('paused'); // no-op на пустом seek оставил бы 'idle'
    expect(shown.at(-1)).toBe('two'); // реально встали в последний слово секции A
    e.destroy();
  });
});

// ── план 4 T5: варианты прогресса (original / adapted) ──────────────────────

describe('progress: варианты original/adapted (план 4 T5)', () => {
  const ZERO = { sectionIdx: 0, blockIdx: 0, wordIdx: 0 };

  it('progressKey: original — СТАРЫЙ ключ без суффикса (миграция нулевая), adapted — суффикс #adapted внутриencodeURIComponent(path)', () => {
    expect(progressKey('C:\\a.md')).toBe('sr.progress.' + encodeURIComponent('C:\\a.md'));
    expect(progressKey('C:\\a.md', 'original')).toBe(progressKey('C:\\a.md'));
    expect(progressKey('C:\\a.md', 'adapted')).toBe(
      'sr.progress.' + encodeURIComponent('C:\\a.md#adapted'),
    );
    expect(progressKey('C:\\a.md', 'adapted')).not.toBe(progressKey('C:\\a.md'));
  });

  it('записи вариантов живут раздельно: adapted save не трогает original и наоборот', () => {
    saveProgress('a.md', 1, { sectionIdx: 0, blockIdx: 0, wordIdx: 1 }, 500, COUNTS);
    saveProgress('a.md', 1, { sectionIdx: 1, blockIdx: 1, wordIdx: 2 }, 600, COUNTS, 'adapted');
    expect(loadProgress('a.md')?.view).toEqual({ sectionIdx: 0, blockIdx: 0, wordIdx: 1 });
    expect(loadProgress('a.md', 'adapted')?.view).toEqual({ sectionIdx: 1, blockIdx: 1, wordIdx: 2 });
    expect(loadProgress('a.md', 'adapted')?.wpm).toBe(600);
  });

  it('de-dup и reject — внутри своего варианта; пустой вариант → null', () => {
    expect(loadProgress('b.md', 'adapted')).toBeNull();
    const first = saveProgress('b.md', 1, ZERO, 500, COUNTS, 'adapted');
    expect(loadProgress('b.md')).toBeNull(); // original-ключа как не было, так и нет
    expect(saveProgress('b.md', 1, ZERO, 500, COUNTS, 'adapted')?.updatedAt).toBe(first?.updatedAt);
    // reject (NaN view) возвращает last stored ТОГО ЖЕ варианта
    const back = saveProgress('b.md', 2, { sectionIdx: NaN, blockIdx: 0, wordIdx: 0 }, 500, COUNTS, 'adapted');
    expect(back).toEqual(first);
    expect(loadProgress('b.md', 'adapted')?.mtimeMs).toBe(1);
  });

  it('clearProgress варианта убирает только свой ключ', () => {
    saveProgress('c.md', 1, ZERO, 500, COUNTS);
    saveProgress('c.md', 1, ZERO, 500, COUNTS, 'adapted');
    clearProgress('c.md', 'adapted');
    expect(loadProgress('c.md', 'adapted')).toBeNull();
    expect(loadProgress('c.md')).not.toBeNull();
  });

  it('формат записи не меняется: path в теле — без суффикса', () => {
    saveProgress('d.md', 1, ZERO, 500, COUNTS, 'adapted');
    const raw = localStorage.getItem(progressKey('d.md', 'adapted')) ?? '';
    expect(JSON.parse(raw).path).toBe('d.md');
  });
});

// ── polish task 8: LRU-потолок для sr.progress.* ────────────────────────────

describe('progress: LRU-потолок 50 документов (polish task 8)', () => {
  const ZERO = { sectionIdx: 0, blockIdx: 0, wordIdx: 0 };

  const progressKeys = (): string[] => {
    const out: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k !== null && k.startsWith('sr.progress.')) out.push(k);
    }
    return out;
  };

  /**
   * Заложить n записей с контролем updatedAt (минута на запись от base).
   * reverse — вставлять от самой СВЕЖЕЙ: localStorage.key(i) идёт в порядке
   * вставки, и тест тогда проверяет выбор жертвы по updatedAt, а не по индексу.
   */
  function seed(n: number, base: number, reverse = false): void {
    const idx = reverse ? [...Array(n).keys()].reverse() : [...Array(n).keys()];
    for (const i of idx) {
      const rec = {
        path: `f${i}.md`,
        mtimeMs: 1,
        view: { sectionIdx: 0, blockIdx: 0, wordIdx: i },
        wpm: 500,
        updatedAt: new Date(base + i * 60_000).toISOString(),
      };
      localStorage.setItem(progressKey(rec.path), serializeProgress(rec));
    }
  }

  const BASE_T = Date.UTC(2026, 10, 1);

  it('потолок — 50 документов', () => {
    expect(PROGRESS_MAX_KEYS).toBe(50);
  });

  it('50 записей → сохранение не вытесняет; 51-я запись — самое старое updatedAt уходит', () => {
    seed(PROGRESS_MAX_KEYS, BASE_T);
    expect(progressKeys()).toHaveLength(PROGRESS_MAX_KEYS);
    saveProgress('new.md', 1, ZERO, 500, COUNTS);
    expect(progressKeys()).toHaveLength(PROGRESS_MAX_KEYS); // потолок держится
    expect(loadProgress('f0.md')).toBeNull(); // самая старая
    expect(loadProgress('f1.md')).not.toBeNull(); // остальные живы
    expect(loadProgress('new.md')).not.toBeNull(); // только что записанная — тем более
    // чтение живой записи её не теряет и не двигает (вытеснение — только после записи)
    loadProgress('f1.md');
    saveProgress('new2.md', 1, ZERO, 500, COUNTS);
    expect(loadProgress('f1.md')).toBeNull(); // теперь очередь f1 — она стала старейшей
    expect(loadProgress('f2.md')).not.toBeNull();
  });

  it('выбор жертвы — по updatedAt, не по порядку вставки/имени ключа', () => {
    seed(PROGRESS_MAX_KEYS, BASE_T, true); // вставлены от свежей к старой
    saveProgress('new.md', 1, ZERO, 500, COUNTS);
    expect(loadProgress('f0.md')).toBeNull(); // f0 — вставлена последней, но старейшая по времени
    expect(loadProgress('f49.md')).not.toBeNull(); // вставлена первой, но свежая — цела
  });

  it('битая запись под sr.progress.* (JSON не парсится) — вытесняется первой', () => {
    seed(PROGRESS_MAX_KEYS, BASE_T);
    localStorage.setItem(progressKey('broken.md'), 'не json');
    saveProgress('new.md', 1, ZERO, 500, COUNTS);
    expect(localStorage.getItem(progressKey('broken.md'))).toBeNull();
    expect(loadProgress('f0.md')).toBeNull(); // и старейшая живая — тоже (нужно освободить 2)
    expect(progressKeys()).toHaveLength(PROGRESS_MAX_KEYS);
  });

  /*
   * план 4 T5: «документ» и «его адаптированный вариант» — разные записи.
   * Лимит считается РАЗДЕЛЬНО по суффиксным группам (original / adapted),
   * иначе 50 адаптированных файлов выжили бы оригиналы из кэша прогресса.
   */
  it('варианты считаются раздельно: 50 original + 50 adapted мирно сосуществуют, переполнение группы не трогает чужую', () => {
    seed(PROGRESS_MAX_KEYS, BASE_T);
    for (let i = 0; i < PROGRESS_MAX_KEYS; i++) {
      const rec = {
        path: `f${i}.md`,
        mtimeMs: 1,
        view: { sectionIdx: 0, blockIdx: 0, wordIdx: i },
        wpm: 500,
        updatedAt: new Date(BASE_T + i * 60_000).toISOString(),
      };
      localStorage.setItem(progressKey(`f${i}.md`, 'adapted'), serializeProgress(rec));
    }
    expect(progressKeys()).toHaveLength(PROGRESS_MAX_KEYS * 2);

    saveProgress('new.md', 1, ZERO, 500, COUNTS); // 51-я original-запись
    expect(progressKeys()).toHaveLength(PROGRESS_MAX_KEYS * 2); // adapted-группа не тронута
    expect(loadProgress('f0.md')).toBeNull(); // старейшая original вытеснена
    expect(loadProgress('f0.md', 'adapted')).not.toBeNull(); // её же adapted-запись жива
    expect(loadProgress('new.md')).not.toBeNull();

    saveProgress('new.md', 1, ZERO, 500, COUNTS, 'adapted'); // 51-я adapted-запись
    expect(loadProgress('f0.md', 'adapted')).toBeNull(); // вытеснена старейшая adapted
    expect(loadProgress('f1.md', 'adapted')).not.toBeNull();
    expect(loadProgress('new.md')).not.toBeNull(); // original-группа теперь цела
  });

  it('вытеснение трогает ТОЛЬКО sr.progress.*: settings и чужие ключи целы', () => {
    saveSettings({ ...DEFAULT_SETTINGS, wpm: 600 });
    localStorage.setItem('sr.other.key', 'x'); // похожее имя — не наш префикс
    localStorage.setItem('unrelated', 'y');
    saveProgress('new.md', 1, ZERO, 500, COUNTS);
    expect(loadSettings().wpm).toBe(600);
    expect(localStorage.getItem('sr.other.key')).toBe('x');
    expect(localStorage.getItem('unrelated')).toBe('y');
  });

  it('rejected write (NaN view) — ничего не вытесняет и не пишет', () => {
    seed(PROGRESS_MAX_KEYS, BASE_T);
    const before = localStorage.length;
    saveProgress('x.md', 1, { sectionIdx: NaN, blockIdx: 0, wordIdx: 0 }, 500, COUNTS);
    expect(localStorage.length).toBe(before);
  });
});
