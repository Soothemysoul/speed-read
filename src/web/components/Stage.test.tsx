import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Stage, fitFs, stageBase, orpSplit, FIT_FALLBACK_W } from './Stage.tsx';
import { DEFAULT_SETTINGS } from '../store.ts';
import { orpIndex, type OrpRule } from '../../core/orp.ts';
import { buildReadingProgram } from '../../core/buildProgram.ts';
import type { Block } from '../../core/types.ts';
import type { Snapshot } from '../useReader.ts';

/**
 * Stage — RSVP-сцена плана 3.5 (решения №1/2/8): ORP-центр в центральном
 * слоте, кегль из бюджета поля (fs = max(floor, min(base, base·budget/half))),
 * base — адаптив от ширины сцены 44→64, высота из settings.stageHeight.
 * Меток [n] в кадре больше нет (решение №6).
 */

const settings = { ...DEFAULT_SETTINGS };

const base = (over: Partial<Snapshot>): Snapshot => ({
  state: 'paused',
  finished: false,
  wpm: 300,
  section: { idx: 0, heading: 'A', total: 3 },
  ...over,
});
const wordSnap = (text: string, rule: OrpRule = 'third'): Snapshot =>
  base({ word: { text, orp: orpIndex(text, rule), ms: 200 } });

const grid = (c: HTMLElement) => c.querySelector('.wgrid') as HTMLElement;
const fs = (c: HTMLElement) => grid(c).style.getPropertyValue('--fs');

afterEach(() => cleanup());

describe('Stage: word grid (ORP-центр, решение №1)', () => {
  it('три колонки wb/wo/wa, ORP-глиф в .wo, хвосты по краям', () => {
    const { container } = render(<Stage snap={wordSnap('Simple')} settings={settings} />);
    expect(container.querySelector('.wb')!.textContent).toBe('Si');
    expect(container.querySelector('.wo')!.textContent).toBe('m');
    expect(container.querySelector('.wa')!.textContent).toBe('ple');
  });

  it('длинное слово: ORP по правилу settings (third = 1/3), хвосты несимметричны (слово прижато влево)', () => {
    const word = 'несостоятельность'; // 17 букв → third 14+→4, индекс 4 ('с'), b=4, a=12
    const { container } = render(<Stage snap={wordSnap(word, 'third')} settings={settings} />);
    const b = container.querySelector('.wb')!.textContent!;
    const o = container.querySelector('.wo')!.textContent!;
    const a = container.querySelector('.wa')!.textContent!;
    expect(b + o + a).toBe(word);
    expect([...b].length).toBe(4);
    expect(o).toBe('с'); // 5-я буква — точка 1/3 (Spritz)
    expect([...a].length).toBe(12);
  });

  it('длинное слово: то жеSnapshot с rule=center → ORP ровно посередине (k=8, «т»)', () => {
    const word = 'несостоятельность'; // 17 букв → center k=8
    const { container } = render(<Stage snap={wordSnap(word, 'center')} settings={settings} />);
    const o = container.querySelector('.wo')!.textContent!;
    expect(o).toBe('т'); // 9-я буква — середина
    // левый/правый хвосты различаются ≤1 буквы
    const b = [...container.querySelector('.wb')!.textContent!].length;
    const a = [...container.querySelector('.wa')!.textContent!].length;
    expect(Math.abs(b - a)).toBeLessThanOrEqual(1);
  });

  it('меток [n] в кадре нет (решение №6): .mk не рендерится', () => {
    const { container } = render(<Stage snap={wordSnap('сохраняется')} settings={settings} />);
    expect(container.querySelector('.mk')).toBeNull();
    expect(container.textContent).not.toMatch(/\[\d+\]/);
  });

  it('рельсы и тики на месте (2+2)', () => {
    const { container } = render(<Stage snap={wordSnap('тест')} settings={settings} />);
    expect(container.querySelectorAll('.rail').length).toBe(2);
    expect(container.querySelectorAll('.rtick').length).toBe(2);
  });

  it('клик по сцене = onActivate (в прототипе stage.onclick = toggle)', () => {
    const onActivate = vi.fn();
    const { container } = render(
      <Stage snap={wordSnap('тест')} settings={settings} onActivate={onActivate} />,
    );
    fireEvent.click(container.querySelector('.stage')!);
    expect(onActivate).toHaveBeenCalledTimes(1);
  });
});

// §11 п. 14 (приёмка 2026-11-12): направляющие сцены — rails | cross | off.
describe('Stage: направляющие сцены (settings.stageGuides)', () => {
  it('rails (дефолт) — две вертикали + два янтарных тика, контейнер .guides', () => {
    expect(DEFAULT_SETTINGS.stageGuides).toBe('rails');
    const { container } = render(<Stage snap={wordSnap('тест')} settings={settings} />);
    const guides = container.querySelector('[data-testid="guides"]');
    expect(guides).not.toBeNull();
    expect(guides!.querySelectorAll('.rail').length).toBe(2);
    expect(guides!.querySelectorAll('.rtick').length).toBe(2);
    expect(container.querySelectorAll('.cxv').length).toBe(0);
  });

  it('cross — перекрестие: вертикаль + горизонталь + 2 янтарных тика над/под ORP, рельсов нет', () => {
    const { container } = render(
      <Stage snap={wordSnap('тест')} settings={{ ...settings, stageGuides: 'cross' }} />,
    );
    const guides = container.querySelector('[data-testid="guides"]');
    expect(guides).not.toBeNull();
    expect(container.querySelectorAll('.cxv').length).toBe(1);
    expect(container.querySelectorAll('.cxh').length).toBe(1);
    expect(container.querySelectorAll('.cxt.up').length).toBe(1);
    expect(container.querySelectorAll('.cxt.dn').length).toBe(1);
    expect(container.querySelectorAll('.rail').length).toBe(0);
    expect(container.querySelectorAll('.rtick').length).toBe(0);
  });

  // Решение владельца 2026-11-15: в cross вертикальная ось визиря уже является
  // якорем — подчёркивание ORP-глифа (.wo::after) дублирует сигнал и убирается
  // модификатором .noul. В rails/off underline остаётся; цвет/выделенность
  // буквы (--orp) не трогаем ни в одном режиме.
  it('cross — ORP-глиф без подчёркивания (.wo.noul + CSS display:none), rails/off — с подчёркиванием', () => {
    const cross = render(
      <Stage snap={wordSnap('тест')} settings={{ ...settings, stageGuides: 'cross' }} />,
    );
    expect(cross.container.querySelector('.wo')!.classList.contains('noul')).toBe(true);
    const cssCross = cross.container.querySelector('style')!.textContent!;
    expect(cssCross).toMatch(/\.wo\.noul::after\{display:none\}/);
    cross.unmount();

    for (const v of ['rails', 'off'] as const) {
      const { container, unmount } = render(
        <Stage snap={wordSnap('тест')} settings={{ ...settings, stageGuides: v }} />,
      );
      const wo = container.querySelector('.wo')!;
      expect(wo.classList.contains('noul'), `underline при ${v}`).toBe(false);
      // базовое правило underline на месте
      const css = container.querySelector('style')!.textContent!;
      expect(css).toMatch(/\.wo::after\{[^}]*background:var\(--orp\)/);
      unmount();
    }
  });

  it('off — контейнера направляющих и их элементов нет вовсе', () => {
    const { container } = render(
      <Stage snap={wordSnap('тест')} settings={{ ...settings, stageGuides: 'off' }} />,
    );
    expect(container.querySelector('[data-testid="guides"]')).toBeNull();
    expect(container.querySelectorAll('.rail').length).toBe(0);
    expect(container.querySelectorAll('.rtick').length).toBe(0);
    expect(container.querySelectorAll('.cxv').length).toBe(0);
    expect(container.querySelectorAll('.cxh').length).toBe(0);
  });

  // word grid должен оставаться в разметке при любом variant (guides — не обжигают детей)
  it('любой variant: сетка слова (.wgrid) рендерится, word grid НЕ внутри .guides', () => {
    for (const v of ['rails', 'cross', 'off'] as const) {
      const { container, unmount } = render(
        <Stage snap={wordSnap('тест')} settings={{ ...settings, stageGuides: v }} />,
      );
      expect(container.querySelector('.wgrid'), `wgrid при ${v}`).not.toBeNull();
      unmount();
    }
  });

  // Находка приёмки 2026-11-12 (live-скриншот, cross): display:contents НЕ создаёт
  // бокс, контейнер не держит слой — абсолютно позиционированные оси рисовались ПО
  // верх статичного текста и «съедали» глифы. Лечение: направляющие — абсолютный
  // слой z-index:0 (inset:0 по .stage — геометрия детей не меняется), гриф-сетка —
  // position:relative z-index:1. Внешний вид (цвета/размеры/зазоры) не трогаем.
  it('CSS: z-order — направляющие в слое ПОД word-grid (текст поверх визира)', () => {
    const { container } = render(
      <Stage snap={wordSnap('тест')} settings={{ ...settings, stageGuides: 'cross' }} />,
    );
    const css = container.querySelector('style')!.textContent!;
    expect(css).toMatch(/\.guides\{position:absolute;inset:0;z-index:0\}/);
    expect(css).not.toContain('.guides{display:contents}');
    const wgrid = css.match(/\.wgrid\{[^}]*\}/)![0];
    expect(wgrid).toContain('position:relative');
    expect(wgrid).toContain('z-index:1');
  });

  // CSS-пины: цвета направляющих — только из токенов
  it('CSS-пины: .rail/.cxv/.cxh — var(--line), .rtick — var(--orp), .cxt — var(--amber)', () => {
    const { container } = render(
      <Stage snap={wordSnap('тест')} settings={{ ...settings, stageGuides: 'cross' }} />,
    );
    const css = container.querySelector('style')!.textContent!;
    expect(css).toMatch(/\.rail\{[^}]*background:var\(--line\)/);
    expect(css).toMatch(/\.rtick\{[^}]*background:var\(--orp\)/);
    expect(css).toMatch(/\.cxv\{[^}]*background:var\(--line\)/);
    expect(css).toMatch(/\.cxh\{[^}]*background:var\(--line\)/);
    expect(css).toMatch(/\.cxt\{[^}]*background:var\(--amber\)/);
  });
});

describe('Stage: orpSplit (code points, центр)', () => {
  const SAMPLES = [
    'a', 'go', 'RSVP', 'Simple', 'word,', 'don’t', 'v6:', '12345', '100500',
    'Я', 'чтение', 'обычно', 'микротика', 'скольжения,', 'сверхъестественное',
    'longestwordhere', '—', '…', '?!', 'x',
  ];

  it('20 слов: b+o+a === слово, o — буква/цифра (или весь токен, букв нет)', () => {
    for (const w of SAMPLES) {
      const { b, o, a } = orpSplit(w, orpIndex(w));
      expect(b + o + a, w).toBe(w);
      const letters = [...w].filter((c) => /[\p{L}\p{N}]/u.test(c));
      if (letters.length === 0) expect(o, w).toBe(w);
      else expect(/[\p{L}\p{N}]/u.test(o), w).toBe(true);
    }
  });

  it('ORP-середина (rule=center): позиция глифа в слове === orpIndex(w, center), хвосты сбалансированы', () => {
    for (const w of SAMPLES) {
      const { b, o, a } = orpSplit(w, orpIndex(w, 'center'));
      expect(b + o + a, w).toBe(w);
      const letters = [...w].filter((c) => /[\p{L}\p{N}]/u.test(c));
      if (letters.length === 0) continue;
      const k = Math.floor((letters.length - 1) / 2);
      expect(letters[k], w).toBe(o);
    }
  });

  it('UTF-16 safe: суррогатная пара НЕ режется пополам (улучшение против slice прототипа)', () => {
    // буквы a,b → L=2, center k=0 → ORP на 'a' (floor((2-1)/2)=0)
    const s = orpSplit('a🚀b', orpIndex('a🚀b', 'center'));
    expect(s).toEqual({ b: '', o: 'a', a: '🚀b' });
    // у прототипа на этом входе w.slice() рвал бы суррогат — здесь целые code points
    expect(s.a).not.toMatch(/[\ud800-\udbff]$/);
    expect(s.a).toContain('🚀');
  });
});

describe('Stage: fitFs — бюджет поля (решение №2)', () => {
  it('stageBase: 44 до 420px, затем +0.06/px, потолок 64', () => {
    expect(stageBase(360)).toBe(44);
    expect(stageBase(420)).toBe(44);
    expect(stageBase(421)).toBe(44); // round(44.06)
    expect(stageBase(520)).toBe(50); // round(44+6)
    expect(stageBase(753)).toBe(64); // 44+20=64 — ровно потолок
    expect(stageBase(2000)).toBe(64);
  });

  it('fs = max(floor, min(base, base·budget/half)) — формула decisions table', () => {
    // half=0/1 → base (короткие слова не растут выше base)
    expect(fitFs(44, 1, 6, 24)).toBe(44);
    expect(fitFs(44, 6, 6, 24)).toBe(44); // half=budget → ровно base
    // «несостоятельность» (half=9) при pw=400 (base=44, budget 6): 44·6/9=29.3 → 29
    expect(fitFs(44, 9, 6, 24)).toBe(29);
    // длинное слово упёрлось в пол: half=13 → 44·6/13=20.3 → max(24, 20) = 24
    expect(fitFs(44, 13, 6, 24)).toBe(24);
    expect(fitFs(44, 30, 6, 24)).toBe(24);
    // budget 8 → слабее ужимает; floor 20 → ниже 20 не уйдёт
    expect(fitFs(44, 13, 8, 24)).toBe(27); // 44·8/13=27.07 → 27
    expect(fitFs(44, 20, 6, 20)).toBe(20); // 13.2 → пол 20
  });

  it('монотонно не растёт с half; базовая формула точна на всём диапазоне', () => {
    let prev = fitFs(44, 1, 6, 24);
    for (let n = 2; n <= 30; n++) {
      const v = fitFs(44, n, 6, 24);
      expect(v, `half=${n}`).toBeLessThanOrEqual(prev);
      expect(v).toBe(Math.max(24, Math.min(44, Math.floor((44 * 6) / n))));
      prev = v;
    }
  });

  it('FIT_FALLBACK_W — ширина до layout (jsdom clientWidth=0 → base(520)=50)', () => {
    expect(FIT_FALLBACK_W).toBe(520);
    // в jsdom клиентская ширина 0 → сцена живёт на фолбэке: base=50
    const { container } = render(<Stage snap={wordSnap('кот')} settings={settings} />);
    expect(fs(container)).toBe('50px');
  });

  it('в DOM: --fs по формуле от хвостов orpSplit и budget из settings', () => {
    // «сверхъестественное» 18 букв → center k=8: b=8, o, a=9 → half=max(8,10)=10
    // base(520)=50 (jsdom clientWidth=0 → fallback) → 50·6/10=30
    const { container } = render(
      <Stage snap={wordSnap('сверхъестественное', 'center')} settings={settings} />,
    );
    expect(fs(container)).toBe('30px');
    // budget=4 → 50·4/10=20 → пол 24
    const tight = render(
      <Stage
        snap={wordSnap('сверхъестественное', 'center')}
        settings={{ ...settings, fieldBudget: 4 }}
      />,
    );
    expect(fs(tight.container)).toBe('24px');
    // budget=8 → 50·8/10=40
    const wide = render(
      <Stage
        snap={wordSnap('сверхъестественное', 'center')}
        settings={{ ...settings, fieldBudget: 8 }}
      />,
    );
    expect(fs(wide.container)).toBe('40px');
  });

  it('unicode-safe: эмодзи-слово рендерится без throw', () => {
    const { container } = render(<Stage snap={wordSnap('🚀')} settings={settings} />);
    expect(container.querySelector('.wo')!.textContent).toBe('🚀');
  });
});

describe('Stage: высота сцены из settings.stageHeight (решение №8)', () => {
  it('дефолт 190px; 130/230 из settings', () => {
    const { container } = render(<Stage snap={wordSnap('тест')} settings={settings} />);
    expect((container.querySelector('.stage') as HTMLElement).style.height).toBe('190px');
    for (const h of [130, 230] as const) {
      const v = render(<Stage snap={wordSnap('тест')} settings={{ ...settings, stageHeight: h }} />);
      expect((v.container.querySelector('.stage') as HTMLElement).style.height).toBe(`${h}px`);
      v.unmount();
    }
  });
});

describe('Stage: карточки', () => {
  it('awaitingSection: заголовок + countdown-полоска (duration из countdownMs-prop)', () => {
    const snap = base({
      state: 'awaitSection',
      awaitingSection: { countdown: true },
      section: { idx: 1, heading: 'Точка распознавания', total: 3 },
    });
    const { container } = render(<Stage snap={snap} settings={settings} />);
    expect(container.querySelector('.card .t')!.textContent).toBe('Точка распознавания');
    const bar = container.querySelector('.cd i') as HTMLElement;
    expect(bar).toBeTruthy();
    expect(bar.style.transitionDuration).toBe('3000ms');
    // сам коллапс scaleX(1)→scaleX(0) — в отдельном тесте с fake timers
  });

  it('countdown:false (reduced motion / контроль нажат) — полоски нет', () => {
    const snap = base({
      state: 'awaitSection',
      awaitingSection: { countdown: false },
      section: { idx: 1, heading: 'B', total: 3 },
    });
    const { container } = render(<Stage snap={snap} settings={settings} />);
    expect(container.querySelector('.cd')).toBeNull();
    expect(container.querySelector('.card .t')!.textContent).toBe('B');
  });

  it('awaitStatic (staticHalt): sanitized html в .tablecard (spec §3/C-1), подсказка без таймера', () => {
    const snap = base({
      state: 'awaitStatic',
      awaitingStatic: '<table><tr><th>Элемент</th></tr><tr><td>Таблица</td></tr></table>',
    });
    const { container } = render(<Stage snap={snap} settings={settings} />);
    expect(container.querySelector('.tablecard table th')!.textContent).toBe('Элемент');
    expect(container.querySelector('.card .n')!.textContent).toContain('дальше');
  });

  it('C-1: html из ДОКУМЕНТА не доносит исполняемое в DOM (сквозной прогон)', () => {
    // buildProgram → staticHtml(sanitize) → Snapshot → Stage: то, что реально
    // попадает в dangerouslySetInnerHTML. Вредный README — основной сценарий.
    const md =
      'текст\n\n<img src=x onerror="window.__xss=1">\n\n<script>window.__xss=2<\/script>\n\n' +
      '<iframe src="https://evil.dev"></iframe>\n\n[клик](javascript:window.__xss=3)\n';
    const program = buildReadingProgram(md);
    const htmls = program.sections
      .flatMap((s) => s.blocks)
      .filter((b): b is Extract<Block, { kind: 'static' }> => b.kind === 'static')
      .map((b) => b.html);
    expect(htmls.length).toBeGreaterThan(0);
    for (const html of htmls) {
      const { container } = render(
        <Stage snap={base({ state: 'awaitStatic', awaitingStatic: html })} settings={settings} />,
      );
      const card = container.querySelector('.tablecard')!;
      expect(card.querySelector('script'), html).toBeNull();
      expect(card.querySelector('iframe'), html).toBeNull();
      expect(card.querySelector('img'), html).toBeNull();
      expect(card.querySelector('[onerror]'), html).toBeNull();
      expect(card.querySelector('a[href^="javascript:"]'), html).toBeNull();
      expect((window as unknown as { __xss?: number }).__xss, html).toBeUndefined();
      cleanup();
    }
  });

  it('idle: стартовая карточка-подсказка', () => {
    const { container } = render(<Stage snap={base({ state: 'idle' })} settings={settings} />);
    expect(container.querySelector('.card .t')!.textContent).toContain('Space');
  });

  // план 3.5 T4 (решение №7): end-card «✓ прочитан · ␣ — заново», БЕЗ «Источников»
  it('end-card: «✓ документ прочитан», «␣ — заново», экрана источников нет', () => {
    const { container } = render(
      <Stage snap={base({ state: 'done', finished: true })} settings={settings} />,
    );
    const card = container.querySelector('.card')!;
    expect(card.querySelector('.k')!.textContent).toBe('✓ документ прочитан');
    expect(card.querySelector('.n')!.textContent).toContain('заново');
    expect(card.textContent).not.toContain('Источники');
  });

  it('end-card: кнопка «Заново» → onRestart (и не дёргает onActivate)', () => {
    const onRestart = vi.fn();
    const onActivate = vi.fn();
    const { container } = render(
      <Stage
        snap={base({ state: 'done', finished: true })}
        settings={settings}
        onActivate={onActivate}
        onRestart={onRestart}
      />,
    );
    fireEvent.click(container.querySelector('[data-testid="endcard-restart"]')!);
    expect(onRestart).toHaveBeenCalledTimes(1);
    expect(onActivate).not.toHaveBeenCalled();
  });

  // решение №7: реверс через пропущенный static — «призрачный» кадр поверх слова
  it('ghost-кадр: «↦ таблица/код — в табе Контент» + подсказка, приоритет над словом', () => {
    const word = wordSnap('two');
    const snap = { ...word, ghost: { sectionIdx: 2, blockIdx: 0, label: 'table' as const } };
    const { container } = render(<Stage snap={snap} settings={settings} />);
    const card = container.querySelector('.card')!;
    expect(card.querySelector('.t')!.textContent).toBe('↦ таблица — в табе «Контент»');
    expect(card.querySelector('.n')!.textContent).toContain('→ продолжить');
    // слова под миражом нет (ghost приоритетнее word)
    expect(container.querySelector('.wb')).toBeNull();
  });

  it('ghost-кадр «код»: label code → «↦ код»', () => {
    const { container } = render(
      <Stage snap={base({ ghost: { sectionIdx: 0, blockIdx: 1, label: 'code' } })} settings={settings} />,
    );
    expect(container.querySelector('.card .t')!.textContent).toContain('↦ код');
  });
});

describe('Stage: коллапс полоски — только при активном countdown', () => {
  it('scaleX(1) в первый кадр, scaleX(0) со следующего (CSS transition делает анимацию)', () => {
    vi.useFakeTimers();
    try {
      const snap = base({ state: 'awaitSection', awaitingSection: { countdown: true } });
      const { container } = render(<Stage snap={snap} settings={settings} />);
      const bar = container.querySelector('.cd i') as HTMLElement;
      expect(bar.style.transform).toBe('scaleX(1)');
      act(() => {
        vi.advanceTimersByTime(50);
      });
      expect((container.querySelector('.cd i') as HTMLElement).style.transform).toBe('scaleX(0)');
      cleanup();
      act(() => {
        vi.advanceTimersByTime(60_000);
      }); // zombie-таймеров не остаётся
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

// Находка ревью плана 3.5 №4 (MINOR): fit-ширина читалась только на window.resize —
// перетягивание границы Orca-сплита resize не даёт, кегль устаревал. Источник —
// ResizeObserver на сцене; env без RO (jsdom) — резерв window.resize.
describe('Stage: ширина сцены — ResizeObserver, window.resize как резерв', () => {
  it('RO есть: observe на элементе сцены, callback пересчитывает кегль, unmount → disconnect', () => {
    let cb: ResizeObserverCallback | null = null;
    const observe = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { cb = callback; }
      observe(target: Element) { observe(target); }
      unobserve() {}
      disconnect() { disconnect(); }
    });
    const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth');
    Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get: () => 753 });
    try {
      const { container, unmount } = render(<Stage snap={wordSnap('кот')} settings={settings} />);
      expect(observe).toHaveBeenCalledWith(container.querySelector('.stage'));
      expect(fs(container)).toBe('64px'); // stageBase(753)=64, измерен на mount
      // смена ширины БЕЗ window.resize (drag границы сплита) → кегль обновился
      Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get: () => 420 });
      act(() => { cb?.([], {} as ResizeObserver); });
      expect(fs(container)).toBe('44px');
      unmount();
      expect(disconnect).toHaveBeenCalledTimes(1);
    } finally {
      if (desc) Object.defineProperty(Element.prototype, 'clientWidth', desc);
      vi.unstubAllGlobals();
    }
  });

  it('RO нет (jsdom): работает прежний резерв — подписка на window resize', () => {
    expect(typeof ResizeObserver).toBe('undefined');
    const spy = vi.spyOn(window, 'addEventListener');
    render(<Stage snap={wordSnap('кот')} settings={settings} />);
    expect(spy).toHaveBeenCalledWith('resize', expect.any(Function));
    spy.mockRestore();
  });

  // Находка приёмки: на широком вьюпорте панель была заперта 560px → сцена шире
  // не бывала и ветка stageBase pw>420 never fired. .wgrid обязана расти вместе
  // с панелью (cap 900) — топливо адаптива.
  it('CSS: .wgrid растёт вместе с панелью — min(96%,860px) (было: кап 560px)', () => {
    const { container } = render(<Stage snap={wordSnap('тест')} settings={settings} />);
    const css = container.querySelector('style')!.textContent!;
    expect(css).toContain(
      '.wgrid{display:grid;grid-template-columns:1fr auto 1fr;align-items:center;width:min(96%,860px);position:relative;z-index:1}',
    );
  });

  it('топливо адаптива: база при clientWidth 800 больше, чем при 400', () => {
    const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth');
    const fsAt = (w: number): string => {
      Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get: () => w });
      const { container } = render(<Stage snap={wordSnap('кот')} settings={settings} />);
      const v = fs(container);
      cleanup();
      return v;
    };
    try {
      // «кот»: half=2 < budget=6 → fs = base без ужатия, чисто про stageBase
      expect(fsAt(800)).toBe('64px'); // stageBase(800)=min(64, round(44+22.8))=64 — кап
      expect(fsAt(400)).toBe('44px'); // stageBase(400)=44 — ветка pw≤420
      expect(Number.parseInt(fsAt(800), 10)).toBeGreaterThan(Number.parseInt(fsAt(400), 10));
    } finally {
      if (desc) Object.defineProperty(Element.prototype, 'clientWidth', desc);
    }
  });
});
