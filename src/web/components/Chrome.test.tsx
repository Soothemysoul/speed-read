import fs from 'node:fs';
import path from 'node:path';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState, type ReactNode } from 'react';
import {
  BOUNDARY_OPTIONS,
  CHROME_CSS,
  Chrome,
  ICONS,
  PALETTE_ORDER,
  STAGE_GUIDE_OPTIONS,
  WPM_FLASH_MS,
  WPM_STEP,
  computeVisualOffset,
  fileLabel,
  SHELF_OPEN_BOTTOM_MARGIN,
  upsertPreset,
} from './Chrome.tsx';
import {
  CARD_OFFSET_MAX,
  DEFAULT_SETTINGS,
  SETTINGS_KEY,
  clampCardOffset,
  loadSettings,
  type ScreenPreset,
  type Settings,
} from '../store.ts';
import { PALETTES } from '../theme.ts';
import { clampWpm } from '../../core/engine.ts';
import { useReader, type ReaderControls, type Snapshot } from '../useReader.ts';
import { Stage } from './Stage.tsx';
import { SectionTabs } from './Drawers.tsx';
import type { ReadingProgram, Section } from '../../core/types.ts';

/**
 * Chrome — хедер/подвал/иконки + панель настроек (task 10).
 *
 * Дизайн-истина docs/design/prototype-v6.html: блоки правил .iconbtn/.hd/.ft/
 * .pb/.wpmbox/.ctl/.hints/.sec/.app вырываются из макета ПОДСТРОЧНО (тест
 * design-truth), иконки — те же инлайновые <path d="…"> из макета, кнопки
 * подписаны теми же title. Chrome про движок НЕ знает: только Snapshot +
 * controls.* + settings/onSettings; персистентность — исключительно
 * store.saveSettings (прямого localStorage в компоненте нет).
 */

const PROTOTYPE = path.resolve('docs/design/prototype-v6.html');
const PROTO_HTML = fs.readFileSync(PROTOTYPE, 'utf8');

/** вырезать из макета блок `<selector>{…}` целиком (до первого «}») */
function protoRule(selector: string): string {
  const from = PROTO_HTML.indexOf(selector + '{');
  if (from === -1) throw new Error(`prototype-v6: нет правила ${selector} — макет поменялся?`);
  const to = PROTO_HTML.indexOf('}', from);
  return PROTO_HTML.slice(from, to + 1);
}

const w = (...t: string[]) => ({ kind: 'words' as const, words: t.map((text) => ({ text, pauseAfter: 1 })) });
const sec = (heading: string | null, brk: boolean, ...blocks: Section['blocks']): Section => ({
  heading,
  level: 1,
  break: brk,
  blocks,
});
const prog = (...sections: Section[]): ReadingProgram => ({
  sections,
  references: [],
  meta: { title: 'test', wordCount: 0 },
});
// program — ссылаемо стабильный const (контракт useReader)
const PROGRAM = prog(sec('A', false, w('one', 'two')), sec('B', true, w('red', 'green')));

const settings: Settings = { ...DEFAULT_SETTINGS, wpm: 400, autoTiming: false, palette: 'A', fontScale: 36 };

const snapOf = (over: Partial<Snapshot>): Snapshot => ({
  state: 'idle',
  finished: false,
  wpm: 400,
  section: { idx: 1, heading: 'Точка распознавания', total: 3 },
  ...over,
});

const stubControls = (): ReaderControls => ({
  toggle: vi.fn(),
  nudgeWpm: vi.fn(),
  stepFwd: vi.fn(),
  stepBack: vi.fn(),
  restartSection: vi.fn(),
  jumpNextSection: vi.fn(),
  skipCountdown: vi.fn(),
  jumpToSection: vi.fn(),
});

const bar = (): HTMLElement => document.querySelector('.pb i') as HTMLElement;
const stored = (): Settings => JSON.parse(localStorage.getItem(SETTINGS_KEY)!) as Settings;

function chrome(over: {
  snap?: Snapshot;
  controls?: ReaderControls;
  settings?: Settings;
  onSettings?: (next: Settings) => void;
  filename?: string;
  progress?: number;
  headerNote?: ReactNode;
  shelfOpen?: boolean;
} = {}) {
  const controls = over.controls ?? stubControls();
  const onSettings = over.onSettings ?? vi.fn();
  const view = render(
    <Chrome
      snap={over.snap ?? snapOf({})}
      controls={controls}
      settings={over.settings ?? settings}
      onSettings={onSettings}
      filename={over.filename ?? 'C:\\docs\\guide.md'}
      progress={over.progress}
      headerNote={over.headerNote}
      shelfOpen={over.shelfOpen}
    />,
  );
  return { ...view, controls, onSettings };
}

// jsdom-дефолт вьюпорта (drag-моки пересписывают innerHeight — возвращаем)
const VIEWPORT_H = window.innerHeight;

/** ⚙-секция «Модель ИИ-адаптации» дёргает глобальный fetch при открытии панели.
 *  Дефолтный мок — 503 no_llm_config (gateway не настроен): секция рисуется
 *  подсказкой без select и не мешает прочим полям; свои mocks — в её describe. */
const stubAdaptModelsDefault = () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify({ error: 'no_llm_config' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        }),
    ),
  );
};

beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('style');
  document.documentElement.removeAttribute('data-theme');
  Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: VIEWPORT_H });
  stubAdaptModelsDefault();
});
afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute('style');
  document.documentElement.removeAttribute('data-theme');
  Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: VIEWPORT_H });
  vi.unstubAllGlobals();
});

describe('Chrome: header (prototype .hd)', () => {
  it('имя файла (basename c / и \\), счётчик § N/M, строка секции', () => {
    const { container } = chrome({ filename: '/var/папки/отчёт.md' });
    expect(screen.getByTestId('chrome-file').textContent).toBe('отчёт.md');
    expect(screen.getByTestId('chrome-count').textContent).toBe('§ 2/3');
    expect(container.querySelector('.sec')!.textContent).toBe('§ Точка распознавания');
    expect(container.querySelector('.hd .f')!.textContent).toBe('отчёт.md');
  });

  it('null-заголовок и битый total не ломают разметку', () => {
    chrome({ snap: snapOf({ section: { idx: 0, heading: null, total: 0 } }) });
    expect(screen.getByTestId('chrome-count').textContent).toBe('§ 1/1');
    expect(document.querySelector('.sec')!.textContent).toBe('— нажмите Space или ▶ —');
  });

  it('fileLabel: basename, слэши обоих видов, пустой вход', () => {
    expect(fileLabel('C:\\docs\\guide.md')).toBe('guide.md');
    expect(fileLabel('/var/папки/отчёт.md')).toBe('отчёт.md');
    expect(fileLabel('guide.md')).toBe('guide.md');
    expect(fileLabel('')).toBe('документ');
    expect(fileLabel('C:\\')).toBe('документ');
  });

  it('I-2: клик по иконке снимает с неё фокус (стрелки не залипают за кнопкой)', () => {
    chrome();
    const play = screen.getByTestId('play-toggle');
    play.focus();
    expect(document.activeElement).toBe(play);
    fireEvent.click(play);
    expect(document.activeElement).not.toBe(play);
    // controls при этом отработаны
  });

  it('−/+ жмут controls.nudgeWpm(±25) и больше ничего', () => {
    const { controls } = chrome();
    fireEvent.click(screen.getByTestId('wpm-down'));
    fireEvent.click(screen.getByTestId('wpm-up'));
    expect(WPM_STEP).toBe(25);
    expect(controls.nudgeWpm).toHaveBeenNthCalledWith(1, -WPM_STEP);
    expect(controls.nudgeWpm).toHaveBeenNthCalledWith(2, WPM_STEP);
    expect(controls.toggle).not.toHaveBeenCalled();
    expect(screen.getByTestId('wpm-down').getAttribute('title')).toBe('−25 wpm (↓)');
    expect(screen.getByTestId('wpm-up').getAttribute('title')).toBe('+25 wpm (↑)');
  });

  it('иконки — инлайновые SVG с path-ами из prototype-v6', () => {
    const protoPaths = new Set([...PROTO_HTML.matchAll(/<path d="([^"]+)"/g)].map((m) => m[1]));
    for (const [name, d] of Object.entries(ICONS)) {
      expect(protoPaths.has(d), `иконка ${name} есть в макете`).toBe(true);
    }
    expect(Object.keys(ICONS).sort()).toEqual(['gear', 'minus', 'next', 'pause', 'play', 'plus', 'restart']);
    // рендер: у каждой кнопки свой <svg><path>
    chrome();
    const paths = [...document.querySelectorAll('.hd svg path')].map((p) => p.getAttribute('d'));
    expect(paths).toEqual([ICONS.minus, ICONS.plus, ICONS.gear]);
  });
});

describe('Chrome: footer controls', () => {
  it('play/pause — иконка от snap.state: playing ⇒ pause, иначе play; клик = controls.toggle', () => {
    const { rerender, controls } = chrome({ snap: snapOf({ state: 'playing' }) });
    expect(screen.getByTestId('icon-pause')).toBeTruthy();
    expect(screen.queryByTestId('icon-play')).toBeNull();
    fireEvent.click(screen.getByTestId('play-toggle'));
    expect(controls.toggle).toHaveBeenCalledTimes(1);

    rerender(
      <Chrome
        snap={snapOf({ state: 'paused' })}
        controls={controls}
        settings={settings}
        onSettings={vi.fn()}
        filename="guide.md"
      />,
    );
    expect(screen.getByTestId('icon-play')).toBeTruthy();
    expect(screen.queryByTestId('icon-pause')).toBeNull();
  });

  it('awaitSection / awaitStatic / done — «▶» (игра нет)', () => {
    for (const state of ['awaitSection', 'awaitStatic', 'done'] as const) {
      const { unmount } = chrome({ snap: snapOf({ state }) });
      expect(screen.getByTestId('icon-play'), state).toBeTruthy();
      expect(screen.queryByTestId('icon-pause'), state).toBeNull();
      unmount();
    }
  });

  it('restart-section → restartSection(), next-section → jumpNextSection()', () => {
    const { controls } = chrome();
    fireEvent.click(screen.getByTestId('restart-section'));
    fireEvent.click(screen.getByTestId('next-section'));
    expect(controls.restartSection).toHaveBeenCalledTimes(1);
    expect(controls.jumpNextSection).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('restart-section').getAttribute('title')).toBe('R — перечитать раздел');
    expect(screen.getByTestId('next-section').getAttribute('title')).toBe('Перейти к следующему разделу');
  });

  it('wpm-рид아웃 = snap.wpm (эффективная скорость движка)', () => {
    chrome({ snap: snapOf({ wpm: 645 }) });
    expect(screen.getByTestId('wpm-badge').textContent).toBe('645 WPM');
  });

  it('progress bar: пропорция из пропа, кламп 0..1, округление %%', () => {
    const a = chrome({ progress: 0.25 });
    expect(bar().style.width).toBe('25%');
    a.unmount();
    const b = chrome({ progress: 7 });
    expect(bar().style.width).toBe('100%');
    b.unmount();
    const c = chrome({ progress: -3 });
    expect(bar().style.width).toBe('0%');
    c.unmount();
    const d = chrome({ progress: 0.3333 });
    expect(bar().style.width).toBe('33%');
    d.unmount();
  });

  it('без progress — оценка по секциям (§2/3 ⇒ 33%), finished ⇒ 100%, NaN ⇒ фолбэк', () => {
    const a = chrome({ snap: snapOf({ section: { idx: 1, heading: 'B', total: 3 } }) });
    expect(bar().style.width).toBe('33%');
    a.unmount();
    const fin = chrome({ snap: snapOf({ state: 'done', finished: true }), progress: Number.NaN });
    expect(bar().style.width).toBe('100%');
    fin.unmount();
    const z = chrome({ snap: snapOf({ section: { idx: 0, heading: 'A', total: 4 } }), progress: Number.NaN });
    expect(bar().style.width).toBe('0%');
    z.unmount();
  });

  it('data-state на корне — зацепка для CSS/тестов task 11', () => {
    chrome({ snap: snapOf({ state: 'playing' }) });
    expect(screen.getByTestId('chrome').getAttribute('data-state')).toBe('playing');
  });

  it('children (Stage) встаёт между .sec и .ft — порядок .app из макета', () => {
    const { container } = render(
      <Chrome
        snap={snapOf({})}
        controls={stubControls()}
        settings={settings}
        onSettings={vi.fn()}
        filename="a.md"
      >
        <div data-testid="stage-slot">stage</div>
      </Chrome>,
    );
    const kids = [...container.querySelector('.app')!.children];
    const iStage = kids.findIndex((el) => el.getAttribute('data-testid') === 'stage-slot');
    const iSec = kids.findIndex((el) => el.classList.contains('sec'));
    const iFt = kids.findIndex((el) => el.classList.contains('ft'));
    expect(iSec).toBeGreaterThan(-1);
    expect(iStage).toBeGreaterThan(iSec);
    expect(iFt).toBeGreaterThan(iStage);
  });
});

describe('Chrome: панель настроек — открытие/закрытие', () => {
  it('шестерёнка открывает и закрывает; data-panel-open на корне; scrim и Esc тоже', () => {
    chrome();
    expect(screen.queryByTestId('settings-panel')).toBeNull();
    expect(screen.getByTestId('chrome').hasAttribute('data-panel-open')).toBe(false);

    fireEvent.click(screen.getByTestId('settings-toggle'));
    expect(screen.getByTestId('settings-panel')).toBeTruthy();
    expect(screen.getByTestId('chrome').getAttribute('data-panel-open')).toBe('true');
    expect(screen.getByTestId('settings-toggle').getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(screen.getByTestId('settings-toggle'));
    expect(screen.queryByTestId('settings-panel')).toBeNull();
    expect(screen.getByTestId('chrome').hasAttribute('data-panel-open')).toBe(false);

    fireEvent.click(screen.getByTestId('settings-toggle'));
    fireEvent.click(screen.getByTestId('panel-scrim'));
    expect(screen.queryByTestId('settings-panel')).toBeNull();

    fireEvent.click(screen.getByTestId('settings-toggle'));
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(screen.queryByTestId('settings-panel')).toBeNull();
  });

  it('переносит фокус в диалог, удерживает Tab внутри и возвращает фокус на шестерёнку', () => {
    chrome();
    const opener = screen.getByTestId('settings-toggle');
    opener.focus();
    fireEvent.click(opener);
    const dialog = screen.getByRole('dialog', { name: 'Настройки' });
    const close = screen.getByRole('button', { name: 'Закрыть настройки' });
    expect(document.activeElement).toBe(close);
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    const last = document.activeElement!;
    expect(dialog.contains(last)).toBe(true);
    expect(last).not.toBe(close);
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: 'Escape' });
    expect(document.activeElement).toBe(opener);
  });

  it('клавиатурный гард: Space/стрелки внутри открытой панели НЕ уходят на document (Reader, task 11)', () => {
    const global = vi.fn();
    document.addEventListener('keydown', global);
    chrome({ snap: snapOf({ state: 'playing' }) });
    fireEvent.click(screen.getByTestId('settings-toggle'));
    const slider = screen.getByTestId('set-wpm');

    fireEvent.keyDown(slider, { key: ' ' });
    fireEvent.keyDown(slider, { key: 'ArrowUp' });
    fireEvent.keyDown(screen.getByTestId('set-boundary'), { key: 'ArrowLeft' });
    fireEvent.keyDown(screen.getByTestId('set-stage-height'), { key: 'ArrowDown' });
    expect(global).not.toHaveBeenCalled();

    // Escape — НЕ глотается: именно он закрывает панель
    fireEvent.keyDown(slider, { key: 'Escape' });
    expect(global).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('settings-panel')).toBeNull();

    // закрытая панель: клавиши проходят глобально (их обработчик — task 11)
    fireEvent.keyDown(screen.getByTestId('wpm-up'), { key: 'ArrowUp' });
    expect(global).toHaveBeenCalledTimes(2);
    document.removeEventListener('keydown', global);
  });
});

describe('Chrome: панель настроек — portal в body (системный слой вне uiScale zoom)', () => {
  // fix 2026-11-15 (владельца): zoom на корне .chrome НЕ должен властвовать над
  // панелью настроек — она position:fixed системный слой, всегда нормального
  // размера. DOM-контракт: при открытии панель (и scrim) —Children document.body,
  // внутри .chrome их быть не может.
  it('открытая панель — ребёнок document.body, а НЕ внутри .chrome; закрытие вычищает body', () => {
    const view = chrome({ settings: { ...settings, uiScale: 1.5 } });
    expect(document.body.querySelector('.settings-panel')).toBeNull();

    fireEvent.click(screen.getByTestId('settings-toggle'));
    const panel = screen.getByTestId('settings-panel');
    expect(panel.parentElement).toBe(document.body);
    expect(screen.getByTestId('panel-scrim').parentElement).toBe(document.body);
    expect(screen.getByTestId('chrome').querySelector('.settings-panel')).toBeNull();

    // React-дерево portal НЕ рвёт: события контролов живые (patch ⇒ onSettings)
    fireEvent.click(screen.getByTestId('set-palette-B'));
    expect(view.onSettings).toHaveBeenCalledWith({ palette: 'B' });

    // закрытие — в body не остаётся мусора
    fireEvent.click(screen.getByTestId('panel-close'));
    expect(screen.queryByTestId('settings-panel')).toBeNull();
    expect(document.body.querySelectorAll('.settings-panel,.panel-scrim')).toHaveLength(0);
  });

  it('гард Reader не ломается portal-ом: data-panel-open — на корне .chrome, виден с document', () => {
    chrome();
    fireEvent.click(screen.getByTestId('settings-toggle'));
    // Reader.settingsPanelOpen() = document.querySelector('[data-panel-open]')
    expect(document.querySelector('[data-panel-open]')).toBe(screen.getByTestId('chrome'));
    // а сам атрибут НЕ переехал на portal-узел панели
    expect(screen.getByTestId('settings-panel').hasAttribute('data-panel-open')).toBe(false);
  });

  it('тема: палитра лежит на document.documentElement — portal-панель вне .chrome получает токены', () => {
    chrome({ settings: { ...settings, palette: 'B' } });
    fireEvent.click(screen.getByTestId('settings-toggle'));
    const html = document.documentElement;
    for (const [name, value] of Object.entries(PALETTES.B)) {
      expect(html.style.getPropertyValue(`--${name}`)).toBe(value);
    }
    // DOM-иерархия панели — прямо от body через documentElement ⇒ var() резолвятся
    expect(screen.getByTestId('settings-panel').parentElement).toBe(document.body);
  });
});

describe('Chrome: панель настроек — модель ИИ-адаптации (v2 профили)', () => {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const openPanel = () => {
    chrome();
    fireEvent.click(screen.getByTestId('settings-toggle'));
  };
  const SAMPLE = {
    id: 'sample',
    name: 'Sample',
    style: 'openai',
    host: 'llm.corp.example',
    model: 'qwen-max',
    listPathAvailable: true,
  };
  const OLLAMA = { id: 'ollama', style: 'openai', host: '127.0.0.1:11434', model: 'llama3', listPathAvailable: false };
  const V2 = { profiles: [SAMPLE, OLLAMA], active: 'sample', models: ['qwen-max', 'glm-4.7'], current: 'qwen-max' };
  type V2Over = Partial<{ profiles: (typeof V2)['profiles']; active: string; models: string[] | null; current: string }>;
  /** мок v2-маршрутов: GET models (по overriding-у) + POST model (пишет тела в posts) */
  const stubV2 = (over: V2Over = {}, posts: Array<Record<string, unknown>> = []) =>
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/adapt/model') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        posts.push(body);
        return json({ ok: true, model: body.model });
      }
      expect(url).toBe('/api/adapt/models');
      return json({ ...V2, ...over });
    }));

  it('GET v2 → селект профиля «name (host)» со value=active, селект модели value=current, подписи', async () => {
    stubV2();
    openPanel();
    // до резолва — заглушка «⏳…», селектов нет
    expect(screen.getByTestId('adapt-model-loading').textContent).toBe('⏳…');
    const profileSelect = (await screen.findByTestId('set-adapt-profile')) as HTMLSelectElement;
    expect(profileSelect.value).toBe('sample');
    expect([...profileSelect.querySelectorAll('option')].map((o) => o.textContent)).toEqual([
      'Sample (llm.corp.example)', // name ?? id + host в скобках
      'ollama (127.0.0.1:11434)', // name нет → id
    ]);
    const select = screen.getByTestId('set-adapt-model') as HTMLSelectElement;
    expect(select.value).toBe('qwen-max');
    expect([...select.querySelectorAll('option')].map((o) => o.textContent)).toEqual(['qwen-max', 'glm-4.7']);
    // честная подпись: адаптацию выполняет активный профиль
    expect(screen.getByTestId('adapt-active-hint').textContent).toContain('активный профиль: Sample');
    // read-only подпись одной строкой
    expect(screen.getByTestId('adapt-model-note').textContent).toBe(
      'смена модели не переадаптирует готовые секции автоматически — кэш различает модели',
    );
    expect(screen.queryByTestId('adapt-model-loading')).toBeNull();
  });

  it('выбор модели (активный профиль) → POST {model, profile:active}; «применено», current смещается', async () => {
    const posts: Array<Record<string, unknown>> = [];
    stubV2({}, posts);
    openPanel();
    const select = (await screen.findByTestId('set-adapt-model')) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'glm-4.7' } });
    await screen.findByTestId('adapt-model-applied');
    expect(posts).toEqual([{ model: 'glm-4.7', profile: 'sample' }]);
    expect(select.value).toBe('glm-4.7');
  });

  it('переключение на не-активный профиль → ручной input с моделью профиля + кнопка «применить», POST {model, profile}; подсказка про llm.active', async () => {
    const posts: Array<Record<string, unknown>> = [];
    stubV2({}, posts);
    openPanel();
    const profileSelect = (await screen.findByTestId('set-adapt-profile')) as HTMLSelectElement;
    fireEvent.change(profileSelect, { target: { value: 'ollama' } });
    // сервер проксирует список только активного профиля → селекта моделей нет
    expect(screen.queryByTestId('set-adapt-model')).toBeNull();
    const input = screen.getByTestId('adapt-model-input') as HTMLInputElement;
    expect(input.value).toBe('llama3'); // префил — текущая модель редактируемого профиля
    expect(screen.getByTestId('adapt-model-manual-hint').textContent).toContain('только для активного профиля');
    expect(screen.getByTestId('adapt-inactive-hint').textContent).toContain('llm.active');
    fireEvent.change(input, { target: { value: 'llama3.1-70b' } });
    fireEvent.click(screen.getByTestId('adapt-model-apply'));
    await screen.findByTestId('adapt-model-applied');
    expect(posts).toEqual([{ model: 'llama3.1-70b', profile: 'ollama' }]);
    // профильная модель обновилась в state: преф после возврата — новая
    fireEvent.change(profileSelect, { target: { value: 'sample' } });
    expect((screen.getByTestId('set-adapt-model') as HTMLSelectElement).value).toBe('qwen-max'); // active не тронут
  });

  it('models:null (active без listPath) → текстовое поле + «применить» вместо селекта, POST с profile=active', async () => {
    const posts: Array<Record<string, unknown>> = [];
    stubV2({ models: null }, posts);
    openPanel();
    await screen.findByTestId('adapt-model-input');
    expect(screen.queryByTestId('set-adapt-model')).toBeNull();
    expect(screen.getByTestId('adapt-model-manual-hint').textContent).toContain('список недоступен — имя модели вручную');
    const input = screen.getByTestId('adapt-model-input') as HTMLInputElement;
    expect(input.value).toBe('qwen-max');
    fireEvent.change(input, { target: { value: 'qwen3-max' } });
    fireEvent.click(screen.getByTestId('adapt-model-apply'));
    await screen.findByTestId('adapt-model-applied');
    expect(posts).toEqual([{ model: 'qwen3-max', profile: 'sample' }]);
    expect((screen.getByTestId('adapt-model-input') as HTMLInputElement).value).toBe('qwen3-max');
  });

  it('пустой manual input → кнопка «применить» disabled, POST не уходит', async () => {
    const posts: Array<Record<string, unknown>> = [];
    stubV2({ models: null }, posts);
    openPanel();
    const input = (await screen.findByTestId('adapt-model-input')) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '   ' } });
    expect((screen.getByTestId('adapt-model-apply') as HTMLButtonElement).disabled).toBe(true);
    expect(posts).toHaveLength(0);
  });

  it('один профиль (v1-конфиг → default) → селекта профиля нет, работает manual hint при models:null', async () => {
    stubV2({ profiles: [SAMPLE], active: 'sample', models: null });
    openPanel();
    await screen.findByTestId('adapt-model-input');
    expect(screen.queryByTestId('set-adapt-profile')).toBeNull();
    expect(screen.getByTestId('adapt-model-manual-hint').textContent).toContain('список недоступен');
  });

  it('антипин: ключи/секреты из ответа в DOM не попадают (UI рендерит только витринные поля)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      json({
        profiles: [
          { ...SAMPLE, key: 'sk-from-response', baseUrl: 'https://x/token-prefix-secret/v1', headers: { 'x-api-key': 'hdr-secret' } },
          { ...OLLAMA, name: 'Ollama local' },
        ],
        active: 'sample',
        models: ['qwen-max'],
        current: 'qwen-max',
      }),
    ));
    openPanel();
    const section = await screen.findByTestId('adapt-model-section');
    const text = section.textContent ?? '';
    for (const secret of ['sk-from-response', 'token-prefix-secret', 'hdr-secret']) {
      expect(text).not.toContain(secret);
    }
    // витрина при этом на месте
    expect(text).toContain('Sample (llm.corp.example)');
    expect(text).toContain('qwen-max');
  });

  it('profiles:[] при 200 → строка-ошибка вместо крэша, остальная панель жива', async () => {
    stubV2({ profiles: [], active: 'sample' });
    openPanel();
    const err = await screen.findByTestId('adapt-model-error');
    expect(err.textContent).toContain('модели недоступны (bad_payload)');
    expect(screen.queryByTestId('set-adapt-profile')).toBeNull();
    expect(screen.queryByTestId('set-adapt-model')).toBeNull();
    // панель ⚙ на месте — приложение не упало
    expect(screen.getByTestId('settings-panel')).not.toBeNull();
  });

  it('503 no_llm_config → строка-подсказка «gateway не настроен», селекты скрыты', async () => {
    openPanel(); // дефолтный мок beforeEach — ровно 503 no_llm_config
    const hint = await screen.findByTestId('adapt-model-error');
    expect(hint.textContent).toContain('gateway не настроен');
    expect(screen.queryByTestId('set-adapt-model')).toBeNull();
    expect(screen.queryByTestId('set-adapt-profile')).toBeNull();
    expect(screen.queryByTestId('adapt-model-loading')).toBeNull();
  });

  it('секция — внутри .settings-panel (theater-затемнение накрывает её всем рядом)', async () => {
    stubV2();
    openPanel();
    const panel = screen.getByTestId('settings-panel');
    await screen.findByTestId('set-adapt-model');
    expect(panel.contains(screen.getByTestId('adapt-model-section'))).toBe(true);
  });
});

describe('Chrome: панель настроек — поля и store', () => {
  const open = (over: Parameters<typeof chrome>[0] = {}) => {
    const view = chrome(over);
    fireEvent.click(screen.getByTestId('settings-toggle'));
    return view;
  };

  it('слайдер wpm 50..1200 step 25 → clampWpm → store + onSettings(клэмпнутый патч)', () => {
    const { onSettings } = open();
    const slider = screen.getByTestId('set-wpm') as HTMLInputElement;
    expect(slider.min).toBe('50');
    expect(slider.max).toBe('1200');
    expect(slider.step).toBe('25');
    expect(slider.value).toBe('400');

    fireEvent.change(slider, { target: { value: '537' } });
    expect(clampWpm(537)).toBe(525); // snap 25
    expect(stored().wpm).toBe(525);
    // onSettings получает КЛЭМПНУТЫЙ патч (клэмп обязан дойти до владельца state)
    expect(onSettings).toHaveBeenCalledWith({ wpm: 525 });

    fireEvent.change(slider, { target: { value: '99999' } });
    expect(stored().wpm).toBe(1200);

    fireEvent.change(slider, { target: { value: '1' } });
    expect(stored().wpm).toBe(50);
    // остальные поля не поехали
    expect(stored().boundary).toBe(settings.boundary);
    expect(stored().palette).toBe('A');
    expect(stored().fontScale).toBe(36);
  });

  it('boundary select: ровно h1|h1h2|all|off → store', () => {
    open();
    const select = screen.getByTestId('set-boundary') as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual(['h1', 'h1h2', 'all', 'off']);
    expect(BOUNDARY_OPTIONS.map((o) => o.value)).toEqual(['h1', 'h1h2', 'all', 'off']);
    fireEvent.change(select, { target: { value: 'h1' } });
    expect(stored().boundary).toBe('h1');
    expect(loadSettings().boundary).toBe('h1');
    // wpm из PROPS в store не уезжает: панель пишет только отредактированное поле
    // (иначе разовый ?wpm= из ссылки стал бы пользовательским дефолтом — review I-2)
    expect(stored().wpm).toBe(DEFAULT_SETTINGS.wpm);
  });

  it('панель правит ТОЛЬКО отредактированное поле: сеансовые значения (override) не персистятся', () => {
    // пользовательский дефолт в store: 300; сеанс несёт разовое 700 из ссылки
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, wpm: 300 }));
    const { onSettings } = open({ settings: { ...settings, wpm: 700 } });

    fireEvent.change(screen.getByTestId('set-floor'), { target: { value: '28' } });

    expect(stored().fitFloor).toBe(28); // отредактированное поле записано
    expect(stored().wpm).toBe(300); // а 700 из props-сеанса — нет
    expect(onSettings).toHaveBeenCalledWith({ fitFloor: 28 });

    // и boundary так же: правка палитры не должна консервировать сеансовый boundary
    fireEvent.click(screen.getByTestId('set-palette-B'));
    expect(stored().palette).toBe('B');
    expect(stored().boundary).toBe(DEFAULT_SETTINGS.boundary);
  });

  it('autoTiming toggle → store (и обратно)', () => {
    open();
    const box = screen.getByTestId('set-auto') as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    expect(stored().autoTiming).toBe(true);
    expect(loadSettings().autoTiming).toBe(true);
  });

  it('палитра: чипы A–F пишут sr.settings И сразу красят CSS-переменные (--orp)', () => {
    const { onSettings } = open();
    expect(PALETTE_ORDER).toEqual(['A', 'B', 'C', 'D', 'E', 'F']);
    const chips = PALETTE_ORDER.map((k) => screen.getByTestId(`set-palette-${k}`));
    expect(chips).toHaveLength(6);
    expect(chips[0].getAttribute('aria-pressed')).toBe('true');
    expect(chips[1].getAttribute('aria-pressed')).toBe('false');
    expect(chips[0].className).toContain('on');
    expect(chips[1].className).not.toContain('on');

    fireEvent.click(screen.getByTestId('set-palette-B'));
    expect(stored().palette).toBe('B');
    expect(document.documentElement.style.getPropertyValue('--orp')).toBe(PALETTES.B.orp);
    expect(document.documentElement.style.getPropertyValue('--bg')).toBe(PALETTES.B.bg);
    expect(onSettings).toHaveBeenCalledWith({ palette: 'B' });

    // светлая тема помечается data-theme=light (applyPalette)
    fireEvent.click(screen.getByTestId('set-palette-C'));
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(stored().palette).toBe('C');
  });

  it('fit-настройки (plan 3.5): budget 4..8 step1 и floor 20..30 step1 → store', () => {
    open();
    const budget = screen.getByTestId('set-budget') as HTMLInputElement;
    expect(budget.min).toBe('4');
    expect(budget.max).toBe('8');
    expect(budget.step).toBe('1');
    expect(budget.value).toBe('6');
    fireEvent.change(budget, { target: { value: '8' } });
    expect(stored().fieldBudget).toBe(8);
    expect(loadSettings().fieldBudget).toBe(8);
    const floor = screen.getByTestId('set-floor') as HTMLInputElement;
    expect(floor.min).toBe('20');
    expect(floor.max).toBe('30');
    fireEvent.change(floor, { target: { value: '28' } });
    expect(stored().fitFloor).toBe(28);
  });

  // приёмка 2026-11-13: stageHeight — свободный слайдер 130..500 (был select 130/190/230)
  it('stageHeight slider 130..500; theater/staticHalt чекбоксы → store', () => {
    open();
    const slider = screen.getByTestId('set-stage-height') as HTMLInputElement;
    expect(slider.type).toBe('range');
    expect(slider.min).toBe('130');
    expect(slider.max).toBe('500');
    fireEvent.change(slider, { target: { value: '230' } });
    expect(stored().stageHeight).toBe(230);
    // theater default on; рубильник staticHalt default off (решение №5/№9)
    const theater = screen.getByTestId('set-theater') as HTMLInputElement;
    expect(theater.checked).toBe(true);
    fireEvent.click(theater);
    expect(stored().theater).toBe(false);
    const halt = screen.getByTestId('set-static-halt') as HTMLInputElement;
    expect(halt.checked).toBe(false);
    fireEvent.click(halt);
    expect(stored().staticHalt).toBe(true);
  });

  // приёмка 2026-11-13: «Точка фиксации» вынесена из панели (поле orpRule живёт
  // в store, дефолт 'third'; правка §11 спеки — не здесь). «Направляющие» — на месте.
  it('§11: селектора «Точка фиксации» больше НЕТ; stageGuides select (дефолт rails) → store', () => {
    const { onSettings } = open();
    expect(screen.queryByTestId('set-orp-rule')).toBeNull();
    const guides = screen.getByTestId('set-stage-guides') as HTMLSelectElement;
    expect([...guides.options].map((o) => o.value)).toEqual(['rails', 'cross', 'off']);
    expect(STAGE_GUIDE_OPTIONS.map((o) => o.value)).toEqual(['rails', 'cross', 'off']);
    expect(guides.value).toBe('rails');
    expect(guides.options[1].textContent).toBe('перекрестие');
    fireEvent.change(guides, { target: { value: 'cross' } });
    expect(stored().stageGuides).toBe('cross');
    expect(loadSettings().stageGuides).toBe('cross');
    expect(onSettings).toHaveBeenCalledWith({ stageGuides: 'cross' });
  });

  // приёмка 2026-11-13: uiScale — слайдер + применение zoom к корню .chrome
  it('uiScale slider 0.6..2.5 step .05, формат ×N.NN → store; zoom на корне .chrome', () => {
    const { onSettings } = open({ settings: { ...settings, uiScale: 1.25 } });
    const slider = screen.getByTestId('set-ui-scale') as HTMLInputElement;
    expect(slider.min).toBe('0.6');
    expect(slider.max).toBe('2.5');
    expect(slider.step).toBe('0.05');
    expect(slider.value).toBe('1.25');
    expect(screen.getByTestId('ui-scale-value').textContent).toBe('×1.25');
    fireEvent.change(slider, { target: { value: '0.8' } });
    expect(stored().uiScale).toBe(0.8);
    expect(onSettings).toHaveBeenCalledWith({ uiScale: 0.8 });

    // применение: inline zoom на корне (в Chromium zoom масштабирует весь интерфейс,
    // а measured clientWidth сцены возвращается в CSS-px ДО zoom ⇒ авто-фит не едет)
    const root = screen.getByTestId('chrome') as HTMLElement;
    expect(root.style.zoom).toBe('1.25');
  });

  it('uiScale дефолт → zoom 1 на корне; ×1 формат', () => {
    chrome();
    const root = screen.getByTestId('chrome') as HTMLElement;
    expect(root.style.zoom).toBe('1');
  });

  // приёмка 2026-11-13: zoom × fit. В jsdom zoom не влияет на layout, поэтому
  // measured clientWidth сцены (0 → fallback 520) НЕ меняется; в Chromium
  // clientWidth возвращается в CSS-px ДО zoom — та же проверка «фит не едет»
  // на масштабе 2× = совпадающий --fs с масштабом 1×.
  it('uiScale НЕ ломает авто-фит сцены: --fs при zoom 2 === --fs при zoom 1', () => {
    const snapWord = snapOf({ word: { text: 'удивительное', orp: 4, ms: 100 } });
    const fsAt = (uiScale: number): string => {
      const view = render(
        <Chrome
          snap={snapWord}
          controls={stubControls()}
          settings={{ ...settings, uiScale }}
          onSettings={vi.fn()}
          filename="a.md"
        >
          <Stage snap={snapWord} settings={{ ...settings, uiScale }} />
        </Chrome>,
      );
      const fs = (view.container.querySelector('.wgrid') as HTMLElement).style.getPropertyValue('--fs');
      view.unmount();
      expect(fs).not.toBe('');
      return fs;
    };
    expect(fsAt(2)).toBe(fsAt(1));
  });

  // приёмка 2026-11-13: pauseScale — масштаб СИЛЫ пауз (engine), UI-слайдер
  it('pauseScale slider 0.5..2 step .05, формат ×N.NN → store', () => {
    const { onSettings } = open({ settings: { ...settings, pauseScale: 1.5 } });
    const slider = screen.getByTestId('set-pause-scale') as HTMLInputElement;
    expect(slider.min).toBe('0.5');
    expect(slider.max).toBe('2');
    expect(slider.step).toBe('0.05');
    expect(slider.value).toBe('1.5');
    expect(screen.getByTestId('pause-scale-value').textContent).toBe('×1.5');
    fireEvent.change(slider, { target: { value: '0.75' } });
    expect(stored().pauseScale).toBe(0.75);
    expect(onSettings).toHaveBeenCalledWith({ pauseScale: 0.75 });
  });

  // приёмка 2026-11-13: panelWidth — ширина панели через --appw
  it('panelWidth slider 400..1400 → store; --appw на корне .chrome', () => {
    const { onSettings } = open({ settings: { ...settings, panelWidth: 1200 } });
    const slider = screen.getByTestId('set-panel-width') as HTMLInputElement;
    expect(slider.min).toBe('400');
    expect(slider.max).toBe('1400');
    expect(slider.value).toBe('1200');
    expect(screen.getByTestId('panel-width-value').textContent).toBe('1200 px');
    fireEvent.change(slider, { target: { value: '1100' } });
    expect(stored().panelWidth).toBe(1100);
    expect(onSettings).toHaveBeenCalledWith({ panelWidth: 1100 });
    const root = screen.getByTestId('chrome') as HTMLElement;
    expect(root.style.getPropertyValue('--appw')).toBe('1200px');
  });

  /* приёмка 2026-11-13: пресеты экрана — {name, uiScale, stageHeight, panelWidth}.
   * Композиция списка — чистый хелпер upsertPreset (перезапись по имени). */
  it('upsertPreset: нового имени → в конец, существующего → перезапись на месте', () => {
    const a: ScreenPreset = { name: 'A', uiScale: 1, stageHeight: 190, panelWidth: 900 };
    const b: ScreenPreset = { name: 'B', uiScale: 0.8, stageHeight: 150, panelWidth: 700 };
    const b2: ScreenPreset = { ...b, panelWidth: 1400 };
    expect(upsertPreset([a], b)).toEqual([a, b]);
    expect(upsertPreset([a, b], b2)).toEqual([a, b2]);
    expect(upsertPreset([], a)).toEqual([a]);
  });

  it('presets UI: сохранить → применить (3 поля) → удалить, persist round-trip', () => {
    // владелец state, как Reader: патч мержится в settings (Chrome пишет в store сам)
    function Harness() {
      const [s, setS] = useState<Settings>(settings);
      return (
        <Chrome
          snap={snapOf({})}
          controls={stubControls()}
          settings={s}
          onSettings={(patch) => setS((prev) => ({ ...prev, ...patch }))}
          filename="a.md"
        />
      );
    }
    render(<Harness />);
    fireEvent.click(screen.getByTestId('settings-toggle'));

    // 1) сохранить текущие (1.25 / 190 / 900) под именем «Ноут»
    fireEvent.change(screen.getByTestId('preset-name'), { target: { value: ' Ноут ' } });
    fireEvent.click(screen.getByTestId('preset-save'));
    expect(loadSettings().presets).toEqual([
      { name: 'Ноут', uiScale: settings.uiScale, stageHeight: settings.stageHeight, panelWidth: settings.panelWidth },
    ]);
    expect((screen.getByTestId('preset-name') as HTMLInputElement).value).toBe(''); // поле очищено

    // 2) сдвигаем слайдеры и применяем пресет → все «экранные» значения вернулись
    fireEvent.change(screen.getByTestId('set-ui-scale'), { target: { value: '2' } });
    fireEvent.change(screen.getByTestId('set-stage-height'), { target: { value: '420' } });
    fireEvent.change(screen.getByTestId('set-panel-width'), { target: { value: '600' } });
    fireEvent.click(screen.getByTestId('preset-apply-0'));
    expect(loadSettings()).toMatchObject({ uiScale: 1, stageHeight: 190, panelWidth: 900 });
    expect((screen.getByTestId('set-ui-scale') as HTMLInputElement).value).toBe('1');

    // 3) перезапись по имени — не дубликат
    fireEvent.change(screen.getByTestId('set-ui-scale'), { target: { value: '1.2' } });
    fireEvent.change(screen.getByTestId('preset-name'), { target: { value: 'Ноут' } });
    fireEvent.click(screen.getByTestId('preset-save'));
    expect(loadSettings().presets).toHaveLength(1);
    expect(loadSettings().presets[0]).toMatchObject({ name: 'Ноут', uiScale: 1.2 });

    // 4) удалить
    fireEvent.click(screen.getByTestId('preset-remove-0'));
    expect(loadSettings().presets).toEqual([]);
    expect(screen.queryAllByTestId(/^preset-apply-/)).toHaveLength(0);
  });

  it('значения полей приходят из props (controlled), не из store', () => {
    const view = render(
      <Chrome
        snap={snapOf({})}
        controls={stubControls()}
        settings={{ ...settings, wpm: 700, palette: 'F', boundary: 'h1h2', fieldBudget: 7, fitFloor: 28, stageHeight: 230, theater: false, staticHalt: true, autoTiming: true, orpRule: 'center', stageGuides: 'cross' }}
        onSettings={vi.fn()}
        filename="a.md"
      />,
    );
    fireEvent.click(screen.getByTestId('settings-toggle'));
    expect((screen.getByTestId('set-wpm') as HTMLInputElement).value).toBe('700');
    expect((screen.getByTestId('set-boundary') as HTMLSelectElement).value).toBe('h1h2');
    expect((screen.getByTestId('set-budget') as HTMLInputElement).value).toBe('7');
    expect((screen.getByTestId('set-floor') as HTMLInputElement).value).toBe('28');
    expect((screen.getByTestId('set-stage-height') as HTMLInputElement).value).toBe('230');
    expect((screen.getByTestId('set-theater') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByTestId('set-static-halt') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('set-auto') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('set-stage-guides') as HTMLSelectElement).value).toBe('cross');
    expect(screen.getByTestId('set-palette-F').className).toContain('on');
    // store пуст — компонент его не читает
    expect(localStorage.getItem(SETTINGS_KEY)).toBeNull();
    view.unmount();
  });
});

describe('Chrome: design-truth против prototype-v6', () => {
  it('иконка-кнопка 30px/radius 8/hover + блоки хедера/футера — слово в слово из макета', () => {
    for (const selector of ['.iconbtn', '.iconbtn:hover', '.iconbtn:active', '.iconbtn svg']) {
      expect(CHROME_CSS, selector).toContain(protoRule(selector));
    }
    // .app выведен из побуквенного сверки: находка приёмки — панель обязана расти
    // с вьюпортом (min(92vw,<панель-настройка>px) через --appw, дефолт 900px), макет
    // v6 заперт на 560px и не правится (дизайн-истина). Отклонение — ТОЛЬКО ширина:
    // остальное правило пиннится пословно, плюс явный пин ниже и в тесте
    // «панель растёт с вьюпортом».
    for (const selector of ['.hd', '.ft', '.pb', '.wpmbox', '.ctl', '.hints', '.sec', '.chip', '.chip.on']) {
      expect(CHROME_CSS, selector).toContain(protoRule(selector));
    }
    expect(CHROME_CSS).toContain(
      // fix-приёмка 2026-11-15 v3: побуквенное отклонение от макета — помимо
      // ширины, clip (.app) заменён на overflow:visible: drawer — attached-sheet
      // (absolute, top:100%), и hidden-клип карточки резал бы висящую под ней
      // панель; position:relative — containing block для drawer. Скругление
      // держат первые/последние дети (.app>.hd / .app>.tabs, пины ниже).
      protoRule('.app')
        .replace('width:min(560px,94vw)', 'width:min(92vw,var(--appw,900px))')
        .replace('overflow:hidden', 'overflow:visible;position:relative'),
    );
    // .iconbtn — 30px, radius 8 (пиннит то, что формулировка не разъехалась)
    expect(protoRule('.iconbtn')).toContain('width:30px');
    expect(protoRule('.iconbtn')).toContain('border-radius:8px');
  });

  it('CSS живёт в <style> компонента, а не в index.html', () => {
    chrome();
    const style = document.querySelector('style[data-chrome]');
    expect(style).toBeTruthy();
    expect(style!.textContent).toContain('.iconbtn');
    expect(style!.textContent).toContain('.settings-panel');
  });
});

describe('Chrome + useReader: кнопки ⇒ движок, бейдж живой', () => {
  it('±25 меняет wpm-бейдж, play/pause меняет иконку по состоянию движка', () => {
    vi.useFakeTimers();
    try {
      let snap: Snapshot = snapOf({});
      function Harness() {
        const r = useReader(PROGRAM, settings);
        snap = r.snap;
        return (
          <Chrome snap={r.snap} controls={r.controls} settings={settings} onSettings={vi.fn()} filename="a.md" />
        );
      }
      render(<Harness />);
      expect(snap.wpm).toBe(400);

      fireEvent.click(screen.getByTestId('wpm-up'));
      expect(snap.wpm).toBe(425);
      expect(screen.getByTestId('wpm-badge').textContent).toBe('425 WPM');

      fireEvent.click(screen.getByTestId('wpm-down'));
      fireEvent.click(screen.getByTestId('wpm-down'));
      expect(snap.wpm).toBe(375);
      // ± не пишет settings.wpm в store: это live-скорость движка (спека §4 —
      // «дефолт» хранит панель), задача 11 синхронизирует с progress.wpm
      expect(localStorage.getItem(SETTINGS_KEY)).toBeNull();

      fireEvent.click(screen.getByTestId('play-toggle'));
      expect(screen.getByTestId('icon-pause')).toBeTruthy();
      expect(snap.view).toEqual({ sectionIdx: 0, blockIdx: 0, wordIdx: 0 });
      fireEvent.click(screen.getByTestId('play-toggle'));
      expect(screen.getByTestId('icon-play')).toBeTruthy();

      fireEvent.click(screen.getByTestId('restart-section'));
      expect(screen.getByTestId('chrome').getAttribute('data-state')).toBe('paused');
      expect(snap.word?.text).toBe('one');
    } finally {
      cleanup();
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });
});

/* ─────────────── polish task 6: §4 «индикатор wpm мигает» ─────────────────── */

describe('Chrome: театр — тонировка хрома на время воспроизведения (plan 3.5 T5)', () => {
  const root = () => screen.getByTestId('chrome');

  it('playing && settings.theater → класс theater на корне; иначе — нет', () => {
    const a = chrome({ snap: snapOf({ state: 'playing' }) }); // theater дефолт true
    expect(a.container.querySelector('.chrome')!.className).toBe('chrome theater');
    a.unmount();

    const b = chrome({ snap: snapOf({ state: 'paused' }) });
    expect(b.container.querySelector('.chrome')!.className).toBe('chrome');
    b.unmount();

    const c = chrome({
      snap: snapOf({ state: 'playing' }),
      settings: { ...settings, theater: false },
    });
    expect(c.container.querySelector('.chrome')!.className).toBe('chrome'); // рубильник решения №9
    c.unmount();
  });

  it('playing, theater off → без класса; data-state не зависит', () => {
    chrome({
      snap: snapOf({ state: 'playing' }),
      settings: { ...settings, theater: false },
    });
    expect(root().getAttribute('data-state')).toBe('playing');
    expect(root().className).not.toContain('theater');
  });

  it('CSS: затемнение hd/div.sec/pb/ctl/tabs/settings (opacity .32, saturate .4, .35s), hover-wake, reduced-motion', () => {
    expect(CHROME_CSS).toContain('.theater .hd,.theater div.sec,.theater .pb,.theater .ctl,.theater .tabs,.theater .settings-panel,.theater .adapt-note{opacity:.32;filter:saturate(.4);transition:.35s}');
    // hover-wake контролов/табов/хедера + строки заголовка и трека прогресса
    expect(CHROME_CSS).toContain('.theater .hd:hover,.theater div.sec:hover,.theater .pb:hover,.theater .ctl:hover,.theater .tabs:hover,.theater .settings-panel:hover,.theater .adapt-note:hover{opacity:1;filter:saturate(1)}');
    // жёлтая кромка открытого таба/drawer гаснет → нейтральная --line
    expect(CHROME_CSS).toContain('.theater .tab.open{border-color:var(--line)}');
    expect(CHROME_CSS).toContain('.theater .drawer{border-bottom-color:var(--line)}');
    // динамические метрики — visibility:hidden в fixed-слотах (min-width держит макет)
    expect(CHROME_CSS).toContain('.theater .wpmbox{visibility:hidden}');
    expect(CHROME_CSS).toContain('.wpmbox{min-width:76px}');
    // reduced-motion → без transition
    expect(CHROME_CSS).toContain('@media (prefers-reduced-motion: reduce){.theater .hd,.theater div.sec,.theater .pb,.theater .ctl,.theater .tabs,.theater .settings-panel,.theater .adapt-note{transition:none}}');
  });

  // Находка догоняющего ревью (диф 0dd91c4..31a4340, №1): «.theater .sec» затемнял
  // и span.sec — метку секции в пункте таба «Контент» (drawer намеренно не тонет:
  // это пользовательский контент). Театр тонит ТОЛЬКО div.sec — хром-строку
  // текущего заголовка (Chrome.tsx: <div className="sec">). Пин на селекторе:
  // jsdom computed-стили каскад не считает, поэтому пиннуем строку CSS-константы.
  it('CSS: theater-затемнение сушено до div.sec — span.sec в drawer-пунктах не тонет', () => {
    // ни одно theater-правило не содержит голый «.sec» (без div-уточнения):
    // матчинг span.sec (метка секции в .content-item) исключён на уровне селектора
    const theaterRules = CHROME_CSS.split('\n').filter((line) => line.includes('.theater'));
    expect(theaterRules.length).toBeGreaterThan(0);
    for (const rule of theaterRules) {
      expect(rule).not.toMatch(/\.theater (?:[^{,]*,)?\.sec(?![\w-])/);
    }
    // точечные пины трёх правил из находки: dim, hover-wake, reduced-motion
    expect(CHROME_CSS).toContain('.theater div.sec,');
    expect(CHROME_CSS).toContain('.theater div.sec:hover,');
    expect(CHROME_CSS).toContain('.theater .hd,.theater div.sec,.theater .pb,.theater .ctl,.theater .tabs,.theater .settings-panel,.theater .adapt-note{transition:none}');
  });

  // Находка ревью плана 3.5 №5 (NIT): hover-wake не будит слепой к клавиатуре хром —
  // таб-пользователь (focus) обязан будить те же блоки тем же способом.
  it('CSS: focus-within будит хром так же, как hover (клавиатурный таб)', () => {
    expect(CHROME_CSS).toContain('.theater .hd:focus-within,.theater .ctl:focus-within,.theater .tabs:focus-within,.theater .settings-panel:focus-within,.theater .adapt-note:focus-within{opacity:1;filter:saturate(1)}');
  });

  // Приёмка плана 3.5, задача 9 («театр»): строка текущего заголовка секции (.sec)
  // и трек прогресса (.pb) — тоже хром, но остались вне правил затемнения.
  // Паттерн пинна тот же: CSS-строка (jsdom computed-стили не считает) + классы в DOM
  // под корнем .chrome.theater. hover-wake применим (обычная хром-строка под мышью);
  // focus-within намеренно НЕТ: внутри .sec/.pb нет фокусируемых детей — будить нечему
  // (клавиатурный таб будит hd/ctl/tabs/settings-panel, где контролы живёт).
  it('CSS: theater тонит и div.sec (заголовок секции), и .pb (трек прогресса), с hover-wake и reduced-motion', () => {
    const { container } = chrome({ snap: snapOf({ state: 'playing' }) }); // theater дефолт true
    const root = container.querySelector('.chrome.theater');
    expect(root).not.toBeNull();
    // «неприкаянные» элементы реально живут под затемняемым корнем
    expect(root!.querySelector('div.sec')).not.toBeNull();
    expect(root!.querySelector('.pb')).not.toBeNull();

    expect(CHROME_CSS).toContain(
      '.theater .hd,.theater div.sec,.theater .pb,.theater .ctl,.theater .tabs,.theater .settings-panel,.theater .adapt-note{opacity:.32;filter:saturate(.4);transition:.35s}',
    );
    expect(CHROME_CSS).toContain(
      '.theater .hd:hover,.theater div.sec:hover,.theater .pb:hover,.theater .ctl:hover,.theater .tabs:hover,.theater .settings-panel:hover,.theater .adapt-note:hover{opacity:1;filter:saturate(1)}',
    );
    expect(CHROME_CSS).toContain(
      '@media (prefers-reduced-motion: reduce){.theater .hd,.theater div.sec,.theater .pb,.theater .ctl,.theater .tabs,.theater .settings-panel,.theater .adapt-note{transition:none}}',
    );
    // wpm-обвязка не задета: бейдж по-прежнему visibility:hidden в fixed-слоте
    expect(CHROME_CSS).toContain('.theater .wpmbox{visibility:hidden}');
  });

  // Находка приёмки (план 4): баннер «⚙ текст пересказан ИИ» (слот headerNote,
  // класс .adapt-note — Reader.tsx) в «театре» не тонул и кричал янтарной
  // кромкой поверх сцены. Правка — баннер в том же семействе theater-dim:
  // те же 3 правила, что .hd/.ctl/.tabs/.settings-panel. В отличие от .sec/.pb,
  // внутри баннера кликабельный «[оригинал]» → будим и hover, и focus-within,
  // чтобы кнопка не стала невидимой мишенью.
  it('CSS: theater тонит и баннер .adapt-note, с hover- и focus-wake, reduced-motion', () => {
    expect(CHROME_CSS).toContain(
      '.theater .hd,.theater div.sec,.theater .pb,.theater .ctl,.theater .tabs,.theater .settings-panel,.theater .adapt-note{opacity:.32;filter:saturate(.4);transition:.35s}',
    );
    expect(CHROME_CSS).toContain(
      '.theater .hd:hover,.theater div.sec:hover,.theater .pb:hover,.theater .ctl:hover,.theater .tabs:hover,.theater .settings-panel:hover,.theater .adapt-note:hover{opacity:1;filter:saturate(1)}',
    );
    // focus-within обязателен: в баннере живёт кнопка «оригинал»
    expect(CHROME_CSS).toContain(
      '.theater .hd:focus-within,.theater .ctl:focus-within,.theater .tabs:focus-within,.theater .settings-panel:focus-within,.theater .adapt-note:focus-within{opacity:1;filter:saturate(1)}',
    );
    expect(CHROME_CSS).toContain(
      '@media (prefers-reduced-motion: reduce){.theater .hd,.theater div.sec,.theater .pb,.theater .ctl,.theater .tabs,.theater .settings-panel,.theater .adapt-note{transition:none}}',
    );
  });

  it('RTL: headerNote под корнем .chrome.theater — DOM на месте, тонировка только в CSS', () => {
    const banner = (
      <div className="adapt-note" data-testid="adapt-banner">
        <span className="grow">⚙ текст пересказан ИИ — проверяйте факты</span>
        <button className="reader-btn" data-testid="banner-original">
          оригинал
        </button>
      </div>
    );
    const { container } = chrome({ snap: snapOf({ state: 'playing' }), headerNote: banner });
    const root = container.querySelector('.chrome.theater');
    expect(root).not.toBeNull();
    // баннер — внутри затемняемого корня (CSS `.theater .adapt-note` его накрывает)
    const note = root!.querySelector('.adapt-note');
    expect(note).not.toBeNull();
    expect(note!.textContent).toContain('текст пересказан ИИ');
    // кликабельность не пострадала: кнопка «оригинал» на месте
    expect(screen.getByTestId('banner-original').textContent).toBe('оригинал');
  });

  // Находка приёмки (браузер-фолбэк): панель была заперта width:min(560px,94vw) →
  // на широком вьюпорте огромные мёртвые поля, и сцене не хватало ширины для
  // адаптива кегля. Панель растёт до 92vw с капом 900px (RSVP шире не нужен);
  // узкие вьюпорты (Orca split ~400px) не меняются — 92vw выигрывает.
  it('CSS: панель растёт с вьюпортом — .app width:min(92vw,var(--appw,900px))', () => {
    expect(CHROME_CSS).toContain('.app{width:min(92vw,var(--appw,900px));');
    expect(CHROME_CSS).not.toContain('min(560px,94vw)');
  });

  // приёмка 2026-11-13 (#4): «театр» остаётся; uiScale — zoom на родителе .chrome,
  // а theater-правила — class-селекторы в поддереве: zoom меняет только размер
  // растра, селекторы и каскад не трогает. Пин: theater--css живёт при любом масштабе.
  it('театр переживает uiScale (zoom родителя): theater-правила в CSS, класс на корне', () => {
    const { container } = chrome({
      snap: snapOf({ state: 'playing' }),
      settings: { ...settings, uiScale: 1.5, theater: true },
    });
    // zoom НЕ мешает ни классу theater, ни правилам CSS — они не про абсолютные px
    const root = container.querySelector('.chrome.theater') as HTMLElement;
    expect(root).not.toBeNull();
    expect(root.style.zoom).toBe('1.5');
    for (const part of ['.theater .hd', '.theater div.sec', '.theater .pb', '.theater .ctl', '.theater .tabs', '.theater .settings-panel', '.theater .adapt-note', '.theater .tab.open', '.theater .drawer', '.theater .wpmbox']) {
      expect(CHROME_CSS, part).toContain(part);
    }
    // theater-правила не содержат px-значений, которые zoom мог бы удвоить дважды
    for (const line of CHROME_CSS.split('\n').filter((l) => l.includes('.theater'))) {
      expect(line).not.toMatch(/\d+px/);
    }
  });
});

describe('Chrome: wpm-бейдж мигает при смене скорости (§4)', () => {
  const rerenderSnap = (view: ReturnType<typeof chrome>, wpm: number): void => {
    view.rerender(
      <Chrome
        snap={snapOf({ wpm })}
        controls={view.controls}
        settings={settings}
        onSettings={vi.fn()}
        filename="a.md"
      />,
    );
  };

  const badge = (): Element => document.querySelector('.wpmbox') as Element;

  it('смена snap.wpm → класс flash на .wpmbox, держится WPM_FLASH_MS и снимается; таймеров не остаётся', () => {
    vi.useFakeTimers();
    try {
      const view = chrome({ snap: snapOf({ wpm: 400 }) });
      expect(badge().classList.contains('flash')).toBe(false);

      rerenderSnap(view, 425);
      expect(WPM_FLASH_MS).toBe(240);
      expect(badge().classList.contains('flash')).toBe(true);

      act(() => {
        vi.advanceTimersByTime(WPM_FLASH_MS - 1);
      });
      expect(badge().classList.contains('flash')).toBe(true);
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(badge().classList.contains('flash')).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('re-render с тем же wpm — НЕ мигает; повторная смена — мигает снова', () => {
    vi.useFakeTimers();
    try {
      const view = chrome({ snap: snapOf({ wpm: 400 }) });
      rerenderSnap(view, 400); // та же скорость, новый объект snap
      expect(badge().classList.contains('flash')).toBe(false);

      rerenderSnap(view, 425);
      act(() => {
        vi.advanceTimersByTime(WPM_FLASH_MS);
      });
      rerenderSnap(view, 450);
      expect(badge().classList.contains('flash')).toBe(true);
    } finally {
      cleanup();
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });

  it('prefers-reduced-motion → класс не навешивается (§10 quality floor)', () => {
    vi.useFakeTimers();
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: true,
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    try {
      const view = chrome({ snap: snapOf({ wpm: 400 }) });
      rerenderSnap(view, 425);
      expect(badge().classList.contains('flash')).toBe(false);
    } finally {
      cleanup();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('CSS: keyframes заданы, длительность = WPM_FLASH_MS, reduced-motion гасит анимацию', () => {
    expect(CHROME_CSS).toMatch(/@keyframes wpm-flash\{/);
    expect(CHROME_CSS).toContain('.wpmbox.flash{animation:wpm-flash 240ms');
    expect(CHROME_CSS).toContain('@media (prefers-reduced-motion: reduce){.wpmbox.flash{animation:none}}');
  });

  // final review 2 (8aa294e): CSS-анимация НЕ перезапускается, пока с того же
  // элемента не снимался класс .flash — серия быстрых ±25 давала одну вспышку.
  // Лечение: React key-счётчик на бейдже → каждая смена wpm перемонтирует узел,
  // анимация стартует заново. Контракт теста: второй DOM-узел ≠ первый.
  it('две смены wpm подряд (вспышка ещё горит) — анимация перезапущена: бейдж перемонтирован, flash активен', () => {
    vi.useFakeTimers();
    try {
      const view = chrome({ snap: snapOf({ wpm: 400 }) });
      rerenderSnap(view, 425);
      const node1 = badge();
      expect(node1.classList.contains('flash')).toBe(true);

      // вторая смена ДО конца вспышки — старый код оставлял тот же узел с тем же
      // классом ⇒ браузер не перезапускал @keyframes, «одна вспышка на серию»
      rerenderSnap(view, 450);
      const node2 = badge();
      expect(node2.classList.contains('flash')).toBe(true);
      expect(node2, 'flash не перезапустился бы на том же DOM-узле').not.toBe(node1);

      act(() => {
        vi.advanceTimersByTime(WPM_FLASH_MS);
      });
      expect(badge().classList.contains('flash')).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('unmount во время вспышки — flash-таймер снят (regression: vi.getTimerCount)', () => {
    vi.useFakeTimers();
    try {
      const view = chrome({ snap: snapOf({ wpm: 400 }) });
      rerenderSnap(view, 425);
      expect(badge().classList.contains('flash')).toBe(true);
      cleanup();
      // сам mount Chrome оставляет 0-мс артефакт jsdom/act (<style> парсинг) —
      // сливаем его advance'ом на 0, чтобы считать ИМЕННО flash-таймер
      act(() => {
        vi.advanceTimersByTime(0);
      });
      // 240-мс flash-таймер обязан быть снят effect-cleanup'ом, иначе он бы
      // пережил артефакт и остался висеть (zombie setFlash на unmounted)
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

/* ────────────── fix-приёмка: полка табов ПОД футером + draggable card ────────────── */

describe('Chrome: порядок карточки — сцена → трек → контролы → полка внизу', () => {
  const draw = (shelf: ReactNode = <div data-testid="shelf-slot">tabs</div>) =>
    render(
      <Chrome
        snap={snapOf({})}
        controls={stubControls()}
        settings={settings}
        onSettings={vi.fn()}
        filename="a.md"
        shelf={shelf}
      >
        <div data-testid="stage-slot">stage</div>
      </Chrome>,
    );

  it('DOM-порядок детей .app: .hd, .sec, stage, .track(.pb), .ft(.ctl), shelf', () => {
    const { container } = draw();
    const kids = [...container.querySelector('.app')!.children];
    const labels = kids.map((el) => el.getAttribute('data-testid') ?? (el.className as string));
    expect(labels).toEqual(['hd', 'chrome-section', 'stage-slot', 'progress-track', 'ft', 'shelf-slot']);
    // трек живёт в .track, контролы — в .ft: theater-селекторы .pb/.ctl не разъехались
    expect(kids[3]!.querySelector('.pb i')).not.toBeNull();
    expect(kids[4]!.querySelector('.ctl')).not.toBeNull();
    // полка — САМЫЙ последний ряд карточки: под плеером, а не между треком и контролами
    expect(kids.at(-1)!.getAttribute('data-testid')).toBe('shelf-slot');
  });

  it('без shelf-пропа ряд не ломается (после трека сразу .ft)', () => {
    const { container } = draw(null);
    const kids = [...container.querySelector('.app')!.children];
    const labels = kids.map((el) => el.getAttribute('data-testid') ?? (el.className as string));
    expect(labels).toEqual(['hd', 'chrome-section', 'stage-slot', 'progress-track', 'ft']);
  });

  // «нижний ящик», а не часть плеера: над полкой — отступ, разделитель (border-top)
  // и panel-фон живёт в .tabs (Reader DRAWER_CSS, пин в Reader.test).
  it('CSS: полка отделена от футера — gap над разделителем', () => {
    expect(CHROME_CSS).toContain('.app>.tabs{margin-top:10px}');
  });

  it('CSS: хедер — ручка перетаскивания (cursor:grab), во время drag — grabbing', () => {
    expect(CHROME_CSS).toContain('.hd{cursor:grab;touch-action:none}');
    expect(CHROME_CSS).toContain('.chrome.dragging .hd{cursor:grabbing}');
  });

  it('CSS: карточка центрируется вертикально SAFE center — верх не отрезается высокой карточкой', () => {
    // Вертикаль здесь — главная ось flex column (justify-content), НЕ align-items:
    // тот остаётся center — ширина карточки ограничена min(92vw,var(--appw)),
    // горизонтального overflow нет.
    // Живая приёмка 2026-11-13 (низкий таб редактора): justify-content:center в
    // flex-контейнере при контенте выше контейнера даёт отрицательный сдвиг —
    // «center-overflow ловушка»: верх .hd (кнопки ±/⚙ и ручка drag) уезжает за
    // край и недоступен ни скроллом, ни перетаскиванием. Лечение — дубликат
    // justify-content:safe center: Chromium при overflow прижимает карточку к
    // началу контейнера (верх доступен, скролл работает); движки без поддержки
    // просто игнорируют вторую строку и остаются на center.
    expect(CHROME_CSS).toContain(
      '.chrome{display:flex;flex-direction:column;align-items:center;justify-content:center;justify-content:safe center;gap:14px;min-height:calc(100vh - var(--chrome-min-offset,70px))}',
    );
  });

  it('CSS: отступ min-height — CSS-переменная --chrome-min-offset, магической 70px в константе нет', () => {
    // 70px — SPA-падинги body (PAGE_SHELL_CSS 20px сверху + 50px снизу) — дефолт
    // var()-фолбэка; редакторский кадр (plugin-orca/editor/editor.css) переопределяет
    // переменную: там body без паддингов, и чужие 70px раздували .chrome над вьюпортом
    // таба, уводя хедер за край.
    expect(CHROME_CSS).toContain('min-height:calc(100vh - var(--chrome-min-offset,70px))');
    expect(CHROME_CSS).not.toContain('min-height:calc(100vh - 70px)');
  });

  // fix-приёмка 2026-11-15 v3 (attached-sheet): drawer — абсолютный ребёнок
  // карточки с top:100% — ВНЕ ПОТОКА: layout рядов .app/сцены от drawer не
  // зависит (открыли/закрыли — сцена не двигается), но панель ВИСЕТ ПОД полоской
  // табов непрерывно (v2-portal fixed ко дну вьюпорта давал разрыв в пол-экрана,
  // живая приёмка 2026-11-15). Якорь :has (ec079cf) по-прежнему отменён — ниже.
  it('CSS-антипин: в CHROME_CSS нет :has — позиция сцены не зависит от drawer', () => {
    expect(CHROME_CSS).not.toMatch(/:has\(/);
    expect(CHROME_CSS).toContain('justify-content:safe center');
  });

  // attached-sheet требует: .app — containing block (position:relative) и НЕ
  // clip'ит висящую под собой панель (overflow:visible вместо макетного hidden).
  // Скругление 16px, которое earlier держал clip, переезжает на первого/последнего
  // in-flow детей: .hd — верх, .tabs (полка, всегда последний ряд) — низ.
  it('CSS: .app — overflow:visible + position:relative, дети скруглены (drawer не клипну)', () => {
    const appRule = CHROME_CSS.split('\n').find((l) => l.startsWith('.app{')) ?? '';
    expect(appRule).toContain('overflow:visible');
    expect(appRule).toContain('position:relative');
    expect(appRule).not.toContain('overflow:hidden');
    expect(CHROME_CSS).toContain('.app>.hd{border-radius:16px 16px 0 0}');
    expect(CHROME_CSS).toContain('.app>.tabs{border-radius:0 0 16px 16px}');
  });

  it('DOM: tab!=null → .drawer — portal в body (fixed sheet), НЕ в дереве карточки', () => {
    const open = draw(<SectionTabs program={PROGRAM} statics={[]} tab="sections" />);
    // v4: панель — fixed sheet от низа карточки до низа вьюпорта (measure в
    // Drawers.tsx); в DOM карточки её нет — layout сцены от drawer не зависит,
    // document-скролл исключён (PAGE_SHELL html,body overflow:hidden).
    const drawer = document.body.querySelector(':scope > .drawer[data-testid="drawer-sections"]');
    expect(drawer).not.toBeNull();
    expect(drawer!.parentElement).toBe(document.body);
    expect(open.container.querySelector('.drawer')).toBeNull();
    open.unmount();
    // закрытая полка (tab=null) — drawer нет ни в карточке, ни в body
    const closed = draw(<SectionTabs program={PROGRAM} statics={[]} tab={null} />);
    expect(closed.container.querySelector('.drawer')).toBeNull();
    expect(document.body.querySelector('.drawer')).toBeNull();
  });
});

describe('Chrome: перетаскивание карточки (drag за хедер, cardOffset)', () => {
  const dragChrome = (over: Parameters<typeof chrome>[0] = {}) => {
    const view = chrome(over);
    const hd = () => view.container.querySelector('.hd') as Element;
    const app = () => view.container.querySelector('.app') as HTMLElement;
    return { ...view, hd, app };
  };

  // Живая приёмка 2026-11-14: live-limit считается по факту места. jsdom без
  // layout — getBoundingClientRect возвращает нули, Chrome трактует это как
  // «не измерено» и откатывается на жёсткий потолок CARD_OFFSET_MAX (поэтому
  // прежние тесты без моков ходят в пределах 1200). Мок — per-node подмена
  // rect: высоты в «внешних» px, той же системы, что Chrome читает в браузере.
  // Приёмка 2026-11-15: мок поднимает и высоту вьюпорта (innerHeight) — жёсткий
  // кап «хедер достижим» считает cardTop ОТ вьюпорта, не от контейнера;
  // по умолчанию контейнер = вьюпорт (верх на нуле, page-scroll отключён).
  const mockHeights = (host: HTMLElement, containerH: number, cardH: number, vh = containerH): void => {
    (host.querySelector('.chrome') as HTMLElement).getBoundingClientRect = () =>
      ({ height: containerH }) as DOMRect;
    (host.querySelector('.app') as HTMLElement).getBoundingClientRect = () =>
      ({ height: cardH }) as DOMRect;
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: vh });
  };

  it('pointerdown→move→up: offset живёт во время drag, на up коммитится в onSettings + store', () => {
    const { hd, app, onSettings } = dragChrome();
    expect(app().style.transform).toBe('translateY(0px)');
    fireEvent.pointerDown(hd(), { pointerId: 1, clientY: 100 });
    fireEvent.pointerMove(hd(), { pointerId: 1, clientY: 140 });
    expect(app().style.transform).toBe('translateY(40px)'); // live-смещение до pointerup
    fireEvent.pointerUp(hd(), { pointerId: 1 });
    expect(onSettings).toHaveBeenCalledWith({ cardOffset: 40 });
    expect(stored().cardOffset).toBe(40);
    // controlled: пока владелец не применил проп, карточка на settings.cardOffset
    expect(app().style.transform).toBe('translateY(0px)');
    expect(loadSettings().cardOffset).toBe(40);
  });

  it('drag без смещения — записи нет (onSettings/store молчат)', () => {
    const { hd, onSettings } = dragChrome();
    fireEvent.pointerDown(hd(), { pointerId: 1, clientY: 50 });
    fireEvent.pointerUp(hd(), { pointerId: 1 });
    expect(onSettings).not.toHaveBeenCalled();
    expect(localStorage.getItem(SETTINGS_KEY)).toBeNull();
  });

  it('offset отсчитывается от текущего cardOffset, жёсткий потолок ±CARD_OFFSET_MAX (1200, место не измерено)', () => {
    const { hd, app } = dragChrome({ settings: { ...settings, cardOffset: 100 } });
    expect(app().style.transform).toBe('translateY(100px)');
    fireEvent.pointerDown(hd(), { pointerId: 1, clientY: 0 });
    fireEvent.pointerMove(hd(), { pointerId: 1, clientY: 5000 });
    expect(CARD_OFFSET_MAX).toBe(1200);
    expect(app().style.transform).toBe(`translateY(${CARD_OFFSET_MAX}px)`);
    fireEvent.pointerMove(hd(), { pointerId: 1, clientY: -5000 });
    expect(app().style.transform).toBe(`translateY(${-CARD_OFFSET_MAX}px)`);
    fireEvent.pointerUp(hd(), { pointerId: 1 });
    expect(clampCardOffset(-1500)).toBe(-1200);
  });

  // сама жалоба приёмки: в высоком кадре (~1000px) упор был в 300 задолго до края
  it('live-limit = фактическое место (containerH − cardH)/2, а не константа 300', () => {
    const view = dragChrome();
    mockHeights(view.container, 1000, 420, 2000); // free = 290; вьюпорт шире — нижний кап не мешает
    fireEvent(window, new Event('resize'));
    fireEvent.pointerDown(view.hd(), { pointerId: 1, clientY: 0 });
    fireEvent.pointerMove(view.hd(), { pointerId: 1, clientY: 500 });
    expect(view.app().style.transform).toBe('translateY(290px)'); // дальше нельзя: край контейнера
    // приёмка 2026-11-15: вверх — до cardTop = 4px (жёсткий кап «хедер достижим»),
    // не до 0: −290 вывел бы верх карточки за границу контейнера на 0 < 4
    fireEvent.pointerMove(view.hd(), { pointerId: 1, clientY: -500 });
    expect(view.app().style.transform).toBe('translateY(-286px)');
  });

  it('переполнение (карточка выше контейнера, но влезает в вьюпорт) — live-минимум 60px', () => {
    const view = dragChrome();
    mockHeights(view.container, 400, 500, 600); // base = −50, live-пол 60; кап [54, 138] не мешает
    fireEvent(window, new Event('resize'));
    fireEvent.pointerDown(view.hd(), { pointerId: 1, clientY: 0 });
    fireEvent.pointerMove(view.hd(), { pointerId: 1, clientY: 500 });
    expect(view.app().style.transform).toBe('translateY(60px)');
  });

  it('resize уменьшил место — визуал климпится, store молчит; следующий drag стартует от визуала', () => {
    const view = dragChrome({ settings: { ...settings, cardOffset: 500 } });
    const { hd, app, onSettings } = view;
    expect(app().style.transform).toBe('translateY(500px)'); // место не измерено → жёсткий потолок
    mockHeights(view.container, 800, 500); // live = 150, но нижний кап: off ≤ (800−12−150−500) = 138
    fireEvent(window, new Event('resize'));
    expect(app().style.transform).toBe('translateY(138px)');
    expect(onSettings).not.toHaveBeenCalled(); // store молча НЕ переписывается
    expect(localStorage.getItem(SETTINGS_KEY)).toBeNull();
    // grab — от ВИДИМОЙ позиции (138), а не от хранимой (500): −10px ⇒ 128
    // (от 500 было бы 490 → clamp обратно в 138, движение вверх отличает их)
    fireEvent.pointerDown(hd(), { pointerId: 1, clientY: 300 });
    fireEvent.pointerMove(hd(), { pointerId: 1, clientY: 290 });
    expect(app().style.transform).toBe('translateY(128px)');
    fireEvent.pointerUp(hd(), { pointerId: 1 });
    expect(onSettings).toHaveBeenCalledWith({ cardOffset: 128 });
  });

  it('много свободного места (700px) — drag до 700 проходит и коммитится (константа 300 больше не преграда)', () => {
    const view = dragChrome();
    mockHeights(view.container, 2000, 600, 2700); // free = 700; вьюпорт шире — нижний кап не мешает
    fireEvent(window, new Event('resize'));
    fireEvent.pointerDown(view.hd(), { pointerId: 1, clientY: 0 });
    fireEvent.pointerMove(view.hd(), { pointerId: 1, clientY: 700 });
    expect(view.app().style.transform).toBe('translateY(700px)');
    fireEvent.pointerUp(view.hd(), { pointerId: 1 });
    expect(view.onSettings).toHaveBeenCalledWith({ cardOffset: 700 });
    expect(stored().cardOffset).toBe(700);
  });

  it('uiScale: rect — внешние px, transform — локальные ⇒ live-лимит делится на zoom', () => {
    const view = dragChrome({ settings: { ...settings, uiScale: 1.25 } });
    mockHeights(view.container, 1000, 420, 2000); // free = 290 внешних px; кап не мешает
    fireEvent(window, new Event('resize'));
    fireEvent.pointerDown(view.hd(), { pointerId: 1, clientY: 0 });
    fireEvent.pointerMove(view.hd(), { pointerId: 1, clientY: 500 });
    expect(view.app().style.transform).toBe('translateY(232px)'); // 290/1.25, round
  });

  it('ResizeObserver на .chrome (перетягивание границы сплита без resize окна), unmount — disconnect', () => {
    let cb: ResizeObserverCallback | null = null;
    const observe = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { cb = callback; }
      observe(target: Element) { observe(target); }
      unobserve() {}
      disconnect() { disconnect(); }
    });
    try {
      const view = dragChrome();
      expect(observe).toHaveBeenCalledWith(view.container.querySelector('.chrome'));
      mockHeights(view.container, 1000, 420, 2000); // вьюпорт шире — тест про RO, нижний кап не мешает
      act(() => {
        cb?.([], {} as ResizeObserver);
      });
      fireEvent.pointerDown(view.hd(), { pointerId: 1, clientY: 0 });
      fireEvent.pointerMove(view.hd(), { pointerId: 1, clientY: 500 });
      expect(view.app().style.transform).toBe('translateY(290px)');
      view.unmount();
      expect(disconnect).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('двойной клик по хедеру — сброс offset в 0 (центровать)', () => {
    const { hd, onSettings } = dragChrome({ settings: { ...settings, cardOffset: 80 } });
    fireEvent.doubleClick(hd());
    expect(onSettings).toHaveBeenCalledWith({ cardOffset: 0 });
    expect(stored().cardOffset).toBe(0);
  });

  // ── Живая приёмка 2026-11-15: карточку утащили за нижний край, «поднять не
  // даёт». Хедер = drag-ручка, скролл страницы отключён (v4) ⇒ инвариант v2
  // «cardTop ≥ 4 И cardBottom ≤ vh − 12» обязан быть ЖЁСТКИМ, а transform/drag/
  // store обязаны жить на ОДНОМ кликнутом значении (computeVisualOffset).
  // Нижний якорь — полка «Контент/Главы/Ссылки» с бейджами: без неё drawer
  // прилипает к ушедшему за край низу карточки и табы недоступны.

  it('нет мёртвой зоны: хранимый за лимитом → transform кликнут, drag от видимого, первый px отзывается, up лечит store', () => {
    const view = dragChrome({ settings: { ...settings, cardOffset: 500 } });
    mockHeights(view.container, 820, 420, 832); // base = 200: live-лимит; вьюпорт 832 — нижний кап ровно не мешает
    fireEvent(window, new Event('resize'));
    const { hd, app, onSettings } = view;
    expect(app().style.transform).toBe('translateY(200px)'); // визуально 200, НЕ 500
    // grab — от видимого 200: −50px ⇒ 150 с ПЕРВОГО пикселя (мёртвой зоны нет)
    fireEvent.pointerDown(hd(), { pointerId: 1, clientY: 300 });
    fireEvent.pointerMove(hd(), { pointerId: 1, clientY: 250 });
    expect(app().style.transform).toBe('translateY(150px)');
    fireEvent.pointerUp(hd(), { pointerId: 1 });
    // self-heal: в store уезжает показанное (легальное) значение
    expect(onSettings).toHaveBeenCalledWith({ cardOffset: 150 });
    expect(stored().cardOffset).toBe(150);
  });

  it('жёсткий кап: контейнер выше вьюпорта (zoom 1.5) — live-лимит НЕ выпускает ХЕДЕР за 4 и НИЖНИЙ КРАЙ за vh − 12', () => {
    const view = dragChrome({ settings: { ...settings, uiScale: 1.5 } });
    // base = (1272−420)/2 = 426; live = 284 — при вьюпорте 800 карточка уехала бы
    // низом за край (cardBottom = 426 + 284×1.5 + 420 = 1272 > 788): ровно с приёмки
    mockHeights(view.container, 1272, 420, 800);
    fireEvent(window, new Event('resize'));
    fireEvent.pointerDown(view.hd(), { pointerId: 1, clientY: 0 });
    fireEvent.pointerMove(view.hd(), { pointerId: 1, clientY: 3000 });
    // off_max = (800 − 12 − 426 − 420)/1.5 = −38.67 → −39: cardBottom = 426 − 58.5 + 420 = 787.5 ≤ 788
    expect(view.app().style.transform).toBe('translateY(-39px)');
    // off_min = (4 − 426)/1.5 = −281.33 → −281: верх карточки ≥ 4px, ручка достижима
    fireEvent.pointerMove(view.hd(), { pointerId: 1, clientY: -3000 });
    expect(view.app().style.transform).toBe('translateY(-281px)');
    fireEvent.pointerUp(view.hd(), { pointerId: 1 });
    expect(view.onSettings).toHaveBeenCalledWith({ cardOffset: -281 });
    expect(stored().cardOffset).toBe(-281); // коммитится только кликнутый visual
  });

  it('приёмка v2 (скрин): stored 500, vh 1272, карточка 900 при zoom 1.5 — полка остаётся на экране', () => {
    const view = dragChrome({ settings: { ...settings, uiScale: 1.5, cardOffset: 500 } });
    mockHeights(view.container, 1272, 900); // vh = containerH = 1272 (окно на весь экран)
    fireEvent(window, new Event('resize'));
    // base = 186, live = 124: v1-кап («только хедер») выпускал низ за край
    // (186 + 124×1.5 + 900 = 1272 > 1260 — shelf под экраном, drawer не открыть);
    // v2 нижний кап: off_max = (1272 − 12 − 186 − 900)/1.5 = 116 → cardBottom = 1260
    expect(view.app().style.transform).toBe('translateY(116px)');
    // валидное значение в новых границах не трогается: 116 + drag вниз остаётся на капе
    fireEvent.pointerDown(view.hd(), { pointerId: 1, clientY: 100 });
    fireEvent.pointerMove(view.hd(), { pointerId: 1, clientY: 200 });
    expect(view.app().style.transform).toBe('translateY(116px)'); // дальше нельзя: полка упёрлась в vh − 12
    fireEvent.pointerUp(view.hd(), { pointerId: 1 });
  });

  // ── fix-приёмка 2026-11-15 v5 (живая приёмка, скрин): открытая полка РЕЗЕРВИРУЕТ
  // низ вьюпорта. Старый кап vh−12 опускал карточку так, что drawer-панель
  // (top = tabs.bottom + 6, без vh−140 клампы — см. Drawers.tsx) не оставляла себе
  // места и наезжала на табы. При shelfOpen нижний кап = vh − SHELF_OPEN_BOTTOM_MARGIN
  // (146 = 140 панель + 6 отступ): карточка останавливается выше, табы живые.
  it('shelfOpen=true: transform оставляет ≥146px снизу; shelfOpen=false — прежнее vh−12', () => {
    const view = dragChrome({ settings: { ...settings, uiScale: 2, cardOffset: 500 }, shelfOpen: true });
    mockHeights(view.container, 1272, 900); // base = 186, zoom 2
    fireEvent(window, new Event('resize'));
    // offMax = (1272 − 146 − 186 − 900)/2 = 20 → cardBottom = 186 + 40 + 900 = 1126 = vh − 146
    expect(view.app().style.transform).toBe('translateY(20px)');
    // drag «вниз до отказа» — кап держит резерв
    fireEvent.pointerDown(view.hd(), { pointerId: 1, clientY: 100 });
    fireEvent.pointerMove(view.hd(), { pointerId: 1, clientY: 3000 });
    expect(view.app().style.transform).toBe('translateY(20px)');
    fireEvent.pointerUp(view.hd(), { pointerId: 1 });
    expect(stored().cardOffset).toBe(20);
    // та же карточка при ЗАКРЫТОЙ полке — как v2: offMax = (1272 − 12 − 186 − 900)/2 = 87
    const closed = dragChrome({ settings: { ...settings, uiScale: 2, cardOffset: 500 } });
    mockHeights(closed.container, 1272, 900);
    fireEvent(window, new Event('resize'));
    expect(closed.app().style.transform).toBe('translateY(87px)');
  });

  it('dblclick-РЕСКУП: хедер за верхним краем (up-clip, карточка не влезает) — dblclick по свободной точке сбрасывает offset', () => {
    const view = dragChrome({ settings: { ...settings, cardOffset: -600 } });
    // cardH 500 > vh − 16 (384) — физически не влезает: приоритет низу, cardTop = −112 < 4
    mockHeights(view.container, 400, 500);
    fireEvent(window, new Event('resize'));
    expect(view.app().style.transform).toBe('translateY(-62px)'); // bottom = vh − 12, хедер недостижим
    // rescue: dblclick по пустой области карточки (.sec) — не нужен доступ к .hd
    fireEvent.doubleClick(view.container.querySelector('.sec')!);
    expect(view.onSettings).toHaveBeenCalledWith({ cardOffset: 0 });
    expect(stored().cardOffset).toBe(0); // store self-heal'ится: при следующем resize карточка центрируется
  });

  it('dblclick по кнопке/инпуту — offset НЕ сбрасывает (target-guard рескейва)', () => {
    const view = dragChrome({ settings: { ...settings, cardOffset: 80 } });
    fireEvent.doubleClick(screen.getByTestId('settings-toggle'));
    fireEvent.doubleClick(screen.getByTestId('play-toggle'));
    expect(view.onSettings).not.toHaveBeenCalled();
    expect(localStorage.getItem(SETTINGS_KEY)).toBeNull();
    expect(view.app().style.transform).toBe('translateY(80px)');
  });

  it('zoom 1.5 арифметика: delta мыши — визуальные px, offset — локальные ⇒ drag / zoom (курсор 1:1)', () => {
    const view = dragChrome({ settings: { ...settings, uiScale: 1.5 } });
    // base = 450, live = 300, кап [−297.33, 468] — в тестовом диапазоне
    mockHeights(view.container, 1200, 300);
    fireEvent(window, new Event('resize'));
    fireEvent.pointerDown(view.hd(), { pointerId: 1, clientY: 100 });
    fireEvent.pointerMove(view.hd(), { pointerId: 1, clientY: 145 }); // 45 визуальных px
    expect(view.app().style.transform).toBe('translateY(30px)'); // 45/1.5 = 30 локальных
  });

  it('валидный хранимый offset в границах — не трогается (ни ре-клампа, ни записи)', () => {
    const view = dragChrome({ settings: { ...settings, cardOffset: 100 } });
    mockHeights(view.container, 800, 400); // base=200, кап [−196, 552] — 100 внутри
    fireEvent(window, new Event('resize'));
    expect(view.app().style.transform).toBe('translateY(100px)');
    fireEvent.pointerDown(view.hd(), { pointerId: 1, clientY: 100 });
    fireEvent.pointerUp(view.hd(), { pointerId: 1 });
    expect(view.onSettings).not.toHaveBeenCalled();
  });

  it('кнопки внутри хедера (±/шестерёнка) drag не начинают', () => {
    const { hd, app, onSettings } = dragChrome();
    fireEvent.pointerDown(screen.getByTestId('settings-toggle'), { pointerId: 1, clientY: 100 });
    fireEvent.pointerMove(hd(), { pointerId: 1, clientY: 260 });
    fireEvent.pointerUp(hd(), { pointerId: 1 });
    expect(onSettings).not.toHaveBeenCalled();
    expect(app().style.transform).toBe('translateY(0px)');
  });

  it('во время drag на корне класс dragging (cursor grabbing), после up — снят', () => {
    const { container, hd } = dragChrome();
    fireEvent.pointerDown(hd(), { pointerId: 1, clientY: 100 });
    expect(container.querySelector('.chrome')!.className).toContain('dragging');
    fireEvent.pointerUp(hd(), { pointerId: 1 });
    expect(container.querySelector('.chrome')!.className).not.toContain('dragging');
  });

  it('Space во время drag наверх не уходит (capture-swallow + preventDefault), стрелки живут', () => {
    const global = vi.fn();
    window.addEventListener('keydown', global); // Reader-стиль: bubble-фаза
    const { hd } = dragChrome();
    fireEvent.pointerDown(hd(), { pointerId: 1, clientY: 100 });
    fireEvent.pointerMove(hd(), { pointerId: 1, clientY: 140 });
    // цель — document.body, не window: capture на window обязан отработать ДО
    // bubble-слушателя Reader (на window-таргете фазы схлопываются в порядок регистрации)
    expect(fireEvent.keyDown(document.body, { code: 'Space', key: ' ' })).toBe(false); // preventDefault
    expect(global).not.toHaveBeenCalled();
    // стрелки не гардятся: переставлять слова можно, удерживая карточку
    expect(fireEvent.keyDown(document.body, { key: 'ArrowRight' })).toBe(true);
    expect(global).toHaveBeenCalledTimes(1);
    fireEvent.pointerUp(hd(), { pointerId: 1 });
    expect(fireEvent.keyDown(document.body, { code: 'Space', key: ' ' })).toBe(true);
    expect(global).toHaveBeenCalledTimes(2);
    window.removeEventListener('keydown', global);
  });
});

describe('computeVisualOffset: единый клипнутый визуал (transform = drag-старт = store)', () => {
  const geom = (containerH: number, cardH: number, zoom = 1, vh = containerH) =>
    ({ containerH, cardH, zoom, vh }) as const;

  it('не измерено (null-геометрия) → жёсткий потолок clampCardOffset; не-число → 0', () => {
    expect(computeVisualOffset(500, null)).toBe(500);
    expect(computeVisualOffset(5000, null)).toBe(CARD_OFFSET_MAX);
    expect(computeVisualOffset(Number.NaN, geom(800, 400))).toBe(0);
    expect(computeVisualOffset(Number.POSITIVE_INFINITY, null)).toBe(0);
  });

  it('free-кламп ±(containerH−cardH)/2/zoom с полом 60px, валидное значение не трогает', () => {
    // вьюпорт 1020 шире контейнера 820: нижний якорь (vh − 12) не мешает, чистый live-лимит
    expect(computeVisualOffset(500, geom(820, 420, 1, 1020))).toBe(200); // live = 200
    expect(computeVisualOffset(100, geom(820, 420, 1, 1020))).toBe(100); // внутри — как есть
    expect(computeVisualOffset(500, geom(400, 500, 1, 600))).toBe(60); // переполнение контейнера → пол 60
  });

  it('инвариант v2: cardTop ≥ 4 И cardBottom ≤ vh − 12 (полка с бейджами остаётся на экране)', () => {
    // живой кейс приёмки (скрин 2026-11-15): vh 1272, карточка 900 при zoom 1.5, stored 500.
    // base = (1272−900)/2 = 186, live = 124 — v1 выпускал низ за край (186 + 124×1.5 + 900 =
    // 1272 > 1260, shelf «Контент/Главы/Ссылки» под экраном, drawer не открыть).
    // v2: off_max = (1272 − 12 − 186 − 900)/1.5 = 116 → cardBottom = 186 + 174 + 900 = 1260
    expect(computeVisualOffset(500, geom(1272, 900, 1.5, 1272))).toBe(116);
  });

  it('не влезает (cardH > vh − 16) — приоритет НИЗУ: bottom = vh − 12, хедер может уйти вверх', () => {
    // карточка 500 в вьюпорте 400: off_min = 54 > off_max = −62, пересечения нет →
    // нижний кап побеждает для ЛЮБОГО stored; cardTop = −50 + (−62) = −112 < 4 —
    // up-clip, rescue-путь: dblclick по любой свободной точке карточки (см. ниже)
    expect(computeVisualOffset(0, geom(400, 500, 1, 400))).toBe(-62);
    expect(computeVisualOffset(500, geom(400, 500, 1, 400))).toBe(-62);
    expect(computeVisualOffset(-500, geom(400, 500, 1, 400))).toBe(-62);
  });

  it('zoom: границы капа в ЛОКАЛЬНЫХ px ((vh − 12 − base − cardH)/zoom), round целыми', () => {
    // base = 400, zoom 2, vh 800: off_max = (800 − 12 − 400 − 200)/2 = 94 < live 200
    expect(computeVisualOffset(500, geom(1000, 200, 2, 800))).toBe(94);
    // off_min = (4 − 400)/2 = −198 (живой −200 сужается капом)
    expect(computeVisualOffset(-500, geom(1000, 200, 2, 800))).toBe(-198);
    // нецелый результат раундится (store хранит целые px): −58/1.5 = −38.67 → −39
    expect(computeVisualOffset(600, geom(1272, 420, 1.5, 800))).toBe(-39);
  });

  // fix-приёмка 2026-11-15 v5: открытая полка (drawer-панель от tabs.bottom+6
  // до низа) резервирует низ вьюпорта — иначе карточка «съедает» панель/табы.
  it('shelfOpen: нижний кап vh − 146 (панель ≥140px + 6px отступ), SHELF_OPEN_BOTTOM_MARGIN = 146', () => {
    expect(SHELF_OPEN_BOTTOM_MARGIN).toBe(146);
    // base = (1272−900)/2 = 186, zoom 2: off_max = (1272 − 146 − 186 − 900)/2 = 20
    expect(computeVisualOffset(500, geom(1272, 900, 2, 1272), true)).toBe(20);
    // shelfOpen=false / параметр опущен — прежнее поведение v2 (vh − 12): 87
    expect(computeVisualOffset(500, geom(1272, 900, 2, 1272), false)).toBe(87);
    expect(computeVisualOffset(500, geom(1272, 900, 2, 1272))).toBe(87);
    // валидное значение внутри резерва не трогается
    expect(computeVisualOffset(10, geom(1272, 900, 2, 1272), true)).toBe(10);
  });
});
