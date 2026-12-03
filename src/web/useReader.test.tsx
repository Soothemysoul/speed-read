import { StrictMode, type ReactNode } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COUNTDOWN_MS, useReader } from './useReader.ts';
import { RsvpEngine, type WordView } from '../core/engine.ts';
import { DEFAULT_SETTINGS, type Settings } from './store.ts';
import { orpIndex } from '../core/orp.ts';
import type { ReadingProgram, Section } from '../core/types.ts';

/**
 * useReader — binding движка к React-state (task 8).
 *
 * Движок даёт события; хук добавляет ровно одно собственное состояние —
 * 3-секундный countdown на границе раздела (§10: таймер живёт в UI, не в
 * движке) — и Snapshot, из которого Stage/Chrome рисуют сцену 1-в-1.
 *
 * Фикстура: A(one,two) → B␣break(red,green) → C␣break(static '<p>T</p>', end).
 * settings: wpm=300, autoTiming=false → база 200 мс/слово, capture-буст 500 мс.
 */

const w = (...t: string[]) => ({ kind: 'words' as const, words: t.map((text) => ({ text, pauseAfter: 1 })) });
const st = (html: string) => ({ kind: 'static' as const, html });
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
const PROGRAM =
  prog(sec('A', false, w('one', 'two')), sec('B', true, w('red', 'green')), sec('C', true, st('<p>T</p>'), w('end')));
const PROG_X = prog(sec('X', false, w('solo')));
// §11 п. 1 (приёмка 2026-11-12): фикстура, на которой правила РАСХОДЯТСЯ:
// 'загадок' L=7 → third 2 / center 3; 'слово' L=5 → third 1 / center 2.
const PROG_ORP = prog(sec('A', false, w('загадок', 'слово')));
// ВАЖНО: program — ссылаемо стабильный const. Хук пересоздаёт движок по смене
// идентификатора program (как React-аргумент deps); инлайн-конструкция
// useReader(makeProgram(), …) на каждый render = бесконечный rebuild-цикл.

const settings: Settings = { ...DEFAULT_SETTINGS, wpm: 300, autoTiming: false };

const advance = (ms: number): void => {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
};

/** доиграть до границы B: one(500 boost) + two(200) = 700 мс */
function toBoundary(controls: { toggle: () => void }): void {
  act(() => controls.toggle());
  advance(700);
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/* ── pin: настройки LIVE, движок НЕ пересобирается (task-89-review Imp-1) ─────
 * Инвариант, который однажды уже стоил zombie-таймеров: жизненный цикл движка
 * ключится ТОЛЬКО на идентичность program. Мутации-контроль: (M4) добавить
 * `settings` в deps эффекта-жизненного цикла → destroy вызывается → red;
 * (M5) очистить тело live-эффекта → snap.wpm устаревает → red.
 * Positive control в конце того же теста: пересборка на смене program — она
 * обязана оставаться, иначе шпион просто слепой.
 */
describe('useReader: settings — live без пересборки движка', () => {
  it('новый объект settings ≠ пересоздание движка; wpm применяется live; program — пересобирает', () => {
    const destroy = vi.spyOn(RsvpEngine.prototype, 'destroy');
    const { result, rerender } = renderHook(
      ({ p, s }: { p: ReadingProgram; s: Settings }) => useReader(p, s),
      { initialProps: { p: PROGRAM, s: settings } },
    );
    act(() => result.current.controls.toggle()); // playing 'one' (буст 500 мс @300)
    destroy.mockClear();
    const controls0 = result.current.controls;

    // (а) идентичность settings сменилась, ЗНАЧЕНИЯ те же → движок живёт
    act(() => rerender({ p: PROGRAM, s: { ...settings } }));
    expect(destroy, 'смена идентичности settings не должна убивать движок').not.toHaveBeenCalled();
    expect(result.current.controls).toBe(controls0); // controls референциально стабильны
    expect(result.current.snap.state).toBe('playing');
    expect(result.current.snap.word?.text).toBe('one');
    expect(vi.getTimerCount()).toBe(1); // тот же таймер движка, не новый

    // (б) wpm из новых settings доходит ДВИЖКУ, без пересборки
    act(() => rerender({ p: PROGRAM, s: { ...settings, wpm: 600 } }));
    expect(destroy).not.toHaveBeenCalled();
    expect(result.current.snap.wpm).toBe(600);
    expect(result.current.snap.word?.text).toBe('one'); // позиция не сброшена
    advance(500); // 'one' досидит СВОЙ старый ms
    expect(result.current.snap.word?.text).toBe('two');
    expect(result.current.snap.word?.ms).toBe(100); // 60000/600 — уже новая скорость

    // (в) positive control: на смене program пересборка обязательна
    act(() => rerender({ p: PROG_X, s: { ...settings, wpm: 600 } }));
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(result.current.snap.state).toBe('idle');
    expect(result.current.snap.section?.heading).toBe('X');
  });

  // §11 п. 1 (приёмка 2026-11-12): смена settings.orpRule — LIVE: движок НЕ
  // пересобирается, эмитит orp по новому правилу (следующее событие), текущий
  // кадр пересчитывает сам хук (wordRef + sync) — сплит Stage не едет.
  it('settings.orpRule: live-смена без пересборки, эмит follows opts, текущий кадр пересчитан', () => {    const destroy = vi.spyOn(RsvpEngine.prototype, 'destroy');
    const { result, rerender } = renderHook(
      ({ p, s }: { p: ReadingProgram; s: Settings }) => useReader(p, s),
      { initialProps: { p: PROG_ORP, s: { ...settings, orpRule: 'third' } } },
    );
    act(() => result.current.controls.toggle()); // playing 'загадок' (third → orp 2)
    destroy.mockClear();
    expect(result.current.snap.word).toMatchObject({ text: 'загадок', orp: 2 });

    // (а) панель выбрала 'center' → движок НЕ destroy-ится, новое правило в opts
    act(() => rerender({ p: PROG_ORP, s: { ...settings, orpRule: 'center' } }));
    expect(destroy, 'смена orpRule не должна пересобирать движок').not.toHaveBeenCalled();
    // (б) ТЕКУЩИЙ кадр пересчитан хуком: 'загадок' center → k=3
    expect(result.current.snap.word).toMatchObject({ text: 'загадок', orp: 3 });
    // (в) СЛЕДУЮЩЕЕ слово движок эмитит уже по center: 'слово' L=5 → k=2 (third дал бы 1)
    advance(500); // 'загадок' досидит свой буст
    expect(result.current.snap.word).toMatchObject({ text: 'слово', orp: 2 });
  });

  // приёмка 2026-11-13: settings.pauseScale — LIVE, как autoTiming: движок НЕ
  // пересобирается, следующие слова уже с новой силой пауз (ms события).
  it('settings.pauseScale: live-смена без пересборки, следующие word.ms масштабируются', () => {
    // 'стоп.' pauseAfter=2.5 → авто-тайминги включены: ms = 200 × (1 + 1.5×scale)
    const pPause = prog(
      sec('A', false, {
        kind: 'words',
        words: [
          { text: 'раз', pauseAfter: 1 },
          { text: 'стоп.', pauseAfter: 2.5 },
          { text: 'два', pauseAfter: 1 },
        ],
      }),
    );
    const destroy = vi.spyOn(RsvpEngine.prototype, 'destroy');
    const { result, rerender } = renderHook(
      ({ p, s }: { p: ReadingProgram; s: Settings }) => useReader(p, s),
      { initialProps: { p: pPause, s: { ...settings, autoTiming: true } } }, // scale 1
    );
    act(() => result.current.controls.toggle()); // 'раз' boost = 200×2.5 = 500
    destroy.mockClear();
    advance(500);
    expect(result.current.snap.word).toMatchObject({ text: 'стоп.', ms: 500 }); // 200×2.5
    act(() => result.current.controls.toggle()); // пауза на 'стоп.'

    act(() => rerender({ p: pPause, s: { ...settings, autoTiming: true, pauseScale: 0.5 } }));
    expect(destroy, 'смена pauseScale не должна пересобирать движок').not.toHaveBeenCalled();
    act(() => result.current.controls.stepBack()); // 'раз' — голотое ×1, scale не трогает
    expect(result.current.snap.word).toMatchObject({ text: 'раз', ms: 200 });
    act(() => result.current.controls.stepFwd()); // 'стоп.' — уже по новой силе: 200×(1+1.5×0.5)
    expect(result.current.snap.word).toMatchObject({ text: 'стоп.', ms: 350 });
  });
});

describe('useReader: M-C — скорость сеанса переживает пересборку движка', () => {
  // Дефолт скорости живёт в settings.wpm, а ± и ?wpm= — СЕАНСОВЫЕ значения.
  // Движок пересоздаётся по идентичности program (stable-program contract),
  // поэтому «взять wpm из settings» на пересборке = потерять скорость читателя
  // при смене boundary / mtime-reload (final review M-C).
  it('nudgeWpm → смена program: новый движок стартует со СЕАНСОВОГО wpm', () => {
    const { result, rerender } = renderHook(
      ({ p, s }: { p: ReadingProgram; s: Settings }) => useReader(p, s),
      { initialProps: { p: PROGRAM, s: settings } }, // settings.wpm = 300
    );
    act(() => result.current.controls.nudgeWpm(100)); // 400 — сеансовая скорость
    expect(result.current.snap.wpm).toBe(400);

    act(() => rerender({ p: PROG_X, s: settings })); // пересборка движка
    expect(result.current.snap.wpm).toBe(400); // НЕ 300
  });

  it('правка settings.wpm (панель) перекрывает сеансовую скорость — явный выбор громче', () => {
    const { result, rerender } = renderHook(
      ({ p, s }: { p: ReadingProgram; s: Settings }) => useReader(p, s),
      { initialProps: { p: PROGRAM, s: settings } },
    );
    act(() => result.current.controls.nudgeWpm(100)); // 400
    act(() => rerender({ p: PROGRAM, s: { ...settings, wpm: 600 } })); // панель: 600
    expect(result.current.snap.wpm).toBe(600);
    // и на пересборке держим 600 (последняя названная скорость), а не 300
    act(() => rerender({ p: PROG_X, s: { ...settings, wpm: 600 } }));
    expect(result.current.snap.wpm).toBe(600);
  });

  it('без сеансовой правки — как раньше: движок стартует с settings.wpm', () => {
    const { result, rerender } = renderHook(
      ({ p, s }: { p: ReadingProgram; s: Settings }) => useReader(p, s),
      { initialProps: { p: PROGRAM, s: settings } },
    );
    expect(result.current.snap.wpm).toBe(300);
    act(() => rerender({ p: PROG_X, s: settings }));
    expect(result.current.snap.wpm).toBe(300);
  });
});

describe('useReader: play + snapshot', () => {
  it('idle → toggle: первое слово с capture-бустом движка (ms=500 при 300 wpm)', () => {
    const { result } = renderHook(() => useReader(PROGRAM, settings));
    expect(result.current.snap.state).toBe('idle');
    expect(result.current.snap.word).toBeUndefined();
    expect(result.current.snap.section).toEqual({ idx: 0, heading: 'A', total: 3 });
    act(() => result.current.controls.toggle());
    expect(result.current.snap.state).toBe('playing');
    // буст считает движок — UI его НЕ дублирует, только показывает ms события
    expect(result.current.snap.word).toEqual({ text: 'one', orp: orpIndex('one'), ms: 500 });
    expect(result.current.snap.view).toEqual({ sectionIdx: 0, blockIdx: 0, wordIdx: 0 });
  });

  it('tick по ms движка меняет snapshot.word (text+orp)', () => {
    const { result } = renderHook(() => useReader(PROGRAM, settings));
    act(() => result.current.controls.toggle());
    advance(500);
    expect(result.current.snap.word).toEqual({ text: 'two', orp: orpIndex('two'), ms: 200 });
  });

  it('awaitSection → карточка следующей секции + авто-continue ровно через COUNTDOWN_MS', () => {
    const { result } = renderHook(() => useReader(PROGRAM, settings));
    toBoundary(result.current.controls);
    expect(COUNTDOWN_MS).toBe(3000);
    expect(result.current.snap.state).toBe('awaitSection');
    expect(result.current.snap.awaitingSection).toEqual({ countdown: true });
    expect(result.current.snap.section).toEqual({ idx: 1, heading: 'B', total: 3 });
    advance(COUNTDOWN_MS - 1);
    expect(result.current.snap.state).toBe('awaitSection');
    advance(1);
    expect(result.current.snap.state).toBe('playing');
    expect(result.current.snap.word?.text).toBe('red'); // вход в секцию — с бустом движка
    expect(result.current.snap.word?.ms).toBe(500);
    expect(result.current.snap.awaitingSection).toBeUndefined();
  });

  it('полный цикл (staticHalt=false): static проходится насквозь, «end» → finished', () => {
    const { result } = renderHook(() => useReader(PROGRAM, settings));
    toBoundary(result.current.controls);
    advance(COUNTDOWN_MS); // → B: red(500) green(200)
    advance(700); // → граница C
    expect(result.current.snap.awaitingSection?.countdown).toBe(true);
    expect(result.current.snap.section?.heading).toBe('C');
    advance(COUNTDOWN_MS); // вход в C: static — НЕ остановка (решение №5)
    expect(result.current.snap.state).toBe('playing');
    expect(result.current.snap.word?.text).toBe('end');
    expect(result.current.snap.awaitingStatic).toBeUndefined();
    advance(500);
    expect(result.current.snap.finished).toBe(true);
    expect(result.current.snap.state).toBe('done');
  });

  it('staticHalt=true (рубель решения №5): static — прежняя остановка без таймера', () => {
    const halt: Settings = { ...settings, staticHalt: true };
    const { result } = renderHook(() => useReader(PROGRAM, halt));
    toBoundary(result.current.controls);
    advance(COUNTDOWN_MS);
    advance(700); // → граница C
    advance(COUNTDOWN_MS); // → вход в C: static
    expect(result.current.snap.state).toBe('awaitStatic');
    expect(result.current.snap.awaitingStatic).toBe('<p>T</p>');
    expect(result.current.snap.view).toEqual({ sectionIdx: 2, blockIdx: 0, wordIdx: -1 });
    advance(COUNTDOWN_MS * 3); // static — только ручное продолжение, таймера нет
    expect(result.current.snap.state).toBe('awaitStatic');
    act(() => result.current.controls.toggle());
    expect(result.current.snap.word?.text).toBe('end');
    advance(500);
    expect(result.current.snap.finished).toBe(true);
  });

  it('на соседних static-блоках показывает и запоминает каждую карточку по очереди', () => {
    const p = prog(sec('A', false, st('<pre>first</pre>'), st('<pre>second</pre>'), w('end')));
    const { result } = renderHook(() => useReader(p, { ...settings, staticHalt: true }));
    act(() => result.current.controls.toggle());
    expect(result.current.snap.awaitingStatic).toBe('<pre>first</pre>');
    act(() => result.current.controls.toggle());
    expect(result.current.snap.awaitingStatic).toBe('<pre>second</pre>');
    expect(result.current.snap.view).toEqual({ sectionIdx: 0, blockIdx: 1, wordIdx: -1 });
    act(() => result.current.controls.toggle());
    expect(result.current.snap.word?.text).toBe('end');
  });
});

describe('useReader: statics/ghost snapshot (план 3.5 T4)', () => {
  // PROGRAM: A(one,two) → B␣(red,green) → C␣(static '<p>T</p>', end)
  const toEndOfC = (controls: { toggle: () => void; skipCountdown: () => void }): void => {
    act(() => controls.toggle()); // playing 'one'
    advance(700); // → граница B
    act(() => controls.skipCountdown()); // red (boost 500), играем
    advance(500); // green
    advance(200); // → граница C
    act(() => controls.skipCountdown()); // static pass-through → 'end' (boost)
  };

  it('staticPass: блок копится в snapshot.statics, дедуп по (section,block)', () => {
    const { result } = renderHook(() => useReader(PROGRAM, settings));
    expect(result.current.snap.statics).toBeUndefined();
    toEndOfC(result.current.controls);
    expect(result.current.snap.word?.text).toBe('end');
    expect(result.current.snap.statics).toEqual([{ sectionIdx: 2, blockIdx: 0, label: 'code' }]);
    // шаг назад и вперёд — тот же блок: без дублей
    act(() => result.current.controls.stepBack());
    act(() => result.current.controls.stepFwd());
    expect(result.current.snap.statics).toEqual([{ sectionIdx: 2, blockIdx: 0, label: 'code' }]);
  });

  it('ghost: ← через пропущенный static → snapshot.ghost (кадр над словом)', () => {
    const { result } = renderHook(() => useReader(PROGRAM, settings));
    toEndOfC(result.current.controls);
    act(() => result.current.controls.stepBack()); // 'end' → 'green' через static
    expect(result.current.snap.word?.text).toBe('green');
    expect(result.current.snap.ghost).toEqual({ sectionIdx: 2, blockIdx: 0, label: 'code' });
    // ghost — НЕ позиция прогресса: view остаётся на слове
    expect(result.current.snap.view).toEqual({ sectionIdx: 1, blockIdx: 0, wordIdx: 1 });
    // следующий контроль снимает мираж (авто-смена при следующем шаге)
    act(() => result.current.controls.stepFwd());
    expect(result.current.snap.ghost).toBeUndefined();
  });

  it('ghost снимается и toggle-ом (␣ = продолжить)', () => {
    const { result } = renderHook(() => useReader(PROGRAM, settings));
    toEndOfC(result.current.controls);
    act(() => result.current.controls.stepBack());
    expect(result.current.snap.ghost).toBeTruthy();
    act(() => result.current.controls.toggle()); // resume из паузы
    expect(result.current.snap.ghost).toBeUndefined();
    expect(result.current.snap.state).toBe('playing');
  });
});

describe('useReader: countdown ownership', () => {
  it('любой контроль отменяет countdown: nudgeWpm → карточка остаётся, таймера нет', () => {
    const { result } = renderHook(() => useReader(PROGRAM, settings));
    toBoundary(result.current.controls);
    advance(1000);
    act(() => result.current.controls.nudgeWpm(100));
    expect(result.current.snap.awaitingSection).toEqual({ countdown: false });
    advance(COUNTDOWN_MS * 3);
    expect(result.current.snap.state).toBe('awaitSection'); // авто-resume НЕ сработал
  });

  it('off-key presses тоже отменяют: stepBack снимает таймер, позиция — предыдущее слово', () => {
    const { result } = renderHook(() => useReader(PROGRAM, settings));
    toBoundary(result.current.controls);
    advance(1000);
    act(() => result.current.controls.stepBack());
    expect(result.current.snap.state).toBe('paused');
    expect(result.current.snap.word?.text).toBe('one');
    advance(COUNTDOWN_MS * 3);
    expect(result.current.snap.state).toBe('paused'); // zombie-таймер не вернул в игру
  });

  it('toggle над карточкой = скип countdown (снимает свой таймер, остаёмся в игре)', () => {
    const { result } = renderHook(() => useReader(PROGRAM, settings));
    toBoundary(result.current.controls);
    advance(1000);
    act(() => result.current.controls.toggle());
    expect(result.current.snap.state).toBe('playing');
    expect(result.current.snap.word?.text).toBe('red');
    // старый countdown снят: единственный fake-timer — движок ('red' armed 500)
    expect(vi.getTimerCount()).toBe(1);
    // 2000 мс — момент, где ЖИВОЙ countdown второй раз дёрнул бы toggle()
    // (= пауза на 'green'); снятый — даёт штатный ход: green → граница C
    advance(2000);
    expect(result.current.snap.state).toBe('awaitSection');
    expect(result.current.snap.section?.heading).toBe('C');
    expect(result.current.snap.word?.text).toBe('green');
  });
});

describe('useReader: controls wrap engine 1:1', () => {
  it('stepFwd/stepBack шагают на паузе; jumpNextSection пересекает карточку границ', () => {
    const { result } = renderHook(() => useReader(PROGRAM, settings));
    act(() => result.current.controls.toggle()); // playing 'one'
    act(() => result.current.controls.stepFwd());
    expect(result.current.snap.state).toBe('paused');
    expect(result.current.snap.word?.text).toBe('two');
    act(() => result.current.controls.stepBack());
    expect(result.current.snap.word?.text).toBe('one');
    act(() => result.current.controls.jumpNextSection()); // two → crossing → first word of B
    expect(result.current.snap.section?.idx).toBe(1);
    expect(result.current.snap.word?.text).toBe('red');
    expect(result.current.snap.state).toBe('paused');
  });

  // polish task 10 (старый тест закреплял old-norm): на карточке границы B
  // sectionIdxRef УЖЕ указывает на B («анонс»), и старый цикл «жди другой
  // индекс» проглатывал секцию B целиком. Новый контракт: ⏭ ВХОДИТ в B.
  it('jumpNextSection в awaitSection: входит в первое слово B, не проглатывая её', () => {
    const { result } = renderHook(() => useReader(PROGRAM, settings));
    toBoundary(result.current.controls); // карточка B (ref.section=1)
    act(() => result.current.controls.jumpNextSection());
    expect(result.current.snap.state).toBe('paused');
    expect(result.current.snap.section?.idx).toBe(1);
    expect(result.current.snap.word?.text).toBe('red'); // ПЕРВОЕ слово B показано
    expect(vi.getTimerCount()).toBe(0); // countdown снят, на паузе таймеров нет
    // и B можно читать: следующий шаг — green, а не прыжок в C
    act(() => result.current.controls.stepFwd());
    expect(result.current.snap.word?.text).toBe('green');
    expect(result.current.snap.section?.idx).toBe(1);
  });

  // план 3.5 (решение №5): static в дефолтном режиме НЕ карточка — ⏭ перешагивает
  // его (engine.stepForward → staticPass) и встаёт на первое слово за статикой.
  it('⏭ из середины A (в игре) → первое слово B; повторный ⏭ из B → переступит static в C', () => {
    const { result } = renderHook(() => useReader(PROGRAM, settings));
    act(() => result.current.controls.toggle()); // playing 'one' — середина A
    act(() => result.current.controls.jumpNextSection());
    expect(result.current.snap.word?.text).toBe('red');
    expect(result.current.snap.state).toBe('paused');
    // из B ⏭: граница C, шаг вперёд переступает static-карточку → слово 'end'
    act(() => result.current.controls.jumpNextSection());
    expect(result.current.snap.section?.idx).toBe(2);
    expect(result.current.snap.state).toBe('paused');
    expect(result.current.snap.word?.text).toBe('end');
    // и static записан в «Контент» (snapshot.statics)
    expect(result.current.snap.statics).toEqual([{ sectionIdx: 2, blockIdx: 0, label: 'code' }]);
  });

  it('⏭ в awaitStatic-режиме (halt) → ВХОДИТ в static-карточку C', () => {
    const halt: Settings = { ...settings, staticHalt: true };
    const { result } = renderHook(() => useReader(PROGRAM, halt));
    act(() => result.current.controls.toggle());
    act(() => result.current.controls.jumpNextSection());
    expect(result.current.snap.word?.text).toBe('red');
    act(() => result.current.controls.jumpNextSection());
    expect(result.current.snap.state).toBe('awaitStatic');
    expect(result.current.snap.awaitingStatic).toBe('<p>T</p>');
    expect(result.current.snap.section?.idx).toBe(2);
  });

  // final review 5: из idle ⏭ гонял цикл «жди другой секционный индекс» от 0 →
  // A (ref 0) проходилась насквозь и пользователь, ещё не начавший чтение,
  // приземлялся в B — ровно тот баг «съеденной первой секции», что чинили в
  // 30d2215, только в idle-ветке. Контракт: ⏭ НЕ пропускает содержимое;
  // из idle это эквивалент stepFwd-from-idle — первое слово A + sectionStart(0).
  it('⏭ из idle: показывает первое слово A, не перескакивая секцию', () => {
    const { result } = renderHook(() => useReader(PROGRAM, settings));
    act(() => result.current.controls.jumpNextSection());
    expect(result.current.snap.state).toBe('paused');
    expect(result.current.snap.word?.text).toBe('one'); // не 'red' — A не съедена
    expect(result.current.snap.section?.idx).toBe(0);
    // A читаема: следующий шаг — 'two', и только потом B
    act(() => result.current.controls.stepFwd());
    expect(result.current.snap.word?.text).toBe('two');
    expect(result.current.snap.section?.idx).toBe(0);
    expect(vi.getTimerCount()).toBe(0); // на паузе таймеров нет
  });

  it('restartSection → перечитать текущую секцию (engine.seek: из игры — остаёмся в игре)', () => {
    const { result } = renderHook(() => useReader(PROGRAM, settings));
    toBoundary(result.current.controls);
    advance(COUNTDOWN_MS);
    advance(600); // green
    expect(result.current.snap.word?.text).toBe('green');
    act(() => result.current.controls.restartSection());
    expect(result.current.snap.word?.text).toBe('red');
    // семантика движка: seek в playing → перепоказ с новым ms БЕЗ буста (§10:
    // seek/restart — перепоказы SPA, буст только старт/граница/resume-из-паузы)
    expect(result.current.snap.state).toBe('playing');
    expect(result.current.snap.word?.ms).toBe(200);
  });

  it('nudgeWpm(delta) — live, новые ms со следующего слова (engine clampWpm внутри)', () => {
    const { result } = renderHook(() => useReader(PROGRAM, settings));
    act(() => result.current.controls.toggle());
    act(() => result.current.controls.nudgeWpm(100));
    expect(result.current.snap.wpm).toBe(400);
    advance(500); // текущее слово досидит до старого ms
    expect(result.current.snap.word?.text).toBe('two');
    expect(result.current.snap.word?.ms).toBe(150); // 60000/400
  });

  it('skipCountdown — no-op вне awaitSection', () => {
    const { result } = renderHook(() => useReader(PROGRAM, settings));
    act(() => result.current.controls.toggle()); // playing 'one'
    act(() => result.current.controls.skipCountdown());
    expect(result.current.snap.word?.text).toBe('one');
    expect(result.current.snap.state).toBe('playing');
  });
});

// initialView — 3-й аргумент хука; отдельные рендеры:
function renderWithView(iv: WordView) {
  return renderHook(() => useReader(PROGRAM, settings, iv));
}

describe('useReader: initialView resume (real)', () => {
  it('seek к слову: state=paused, word=B/green, view=initialView', () => {
    const { result } = renderWithView({ sectionIdx: 1, blockIdx: 0, wordIdx: 1 });
    expect(result.current.snap.state).toBe('paused');
    expect(result.current.snap.word?.text).toBe('green');
    expect(result.current.snap.section).toEqual({ idx: 1, heading: 'B', total: 3 });
    expect(result.current.snap.view).toEqual({ sectionIdx: 1, blockIdx: 0, wordIdx: 1 });
  });

  // план 3.5 T4 (resume-кламп): статичная позиция (wordIdx −1) + выключенный
  // halt → «стоять» негде, клампимся к первому слову после статика.
  it('resume со static-позиции (wordIdx −1), halt выкл → кламп к следующему слову', () => {
    const { result } = renderWithView({ sectionIdx: 2, blockIdx: 0, wordIdx: -1 });
    expect(result.current.snap.state).toBe('paused');
    expect(result.current.snap.word?.text).toBe('end');
    expect(result.current.snap.view).toEqual({ sectionIdx: 2, blockIdx: 1, wordIdx: 0 });
    expect(result.current.snap.awaitingStatic).toBeUndefined();
    expect(result.current.snap.section?.heading).toBe('C');
  });

  it('resume со static-позиции в halt-режиме → awaitStatic с html (seek sectionStart не эмитит)', () => {
    const { result } = renderHook(() =>
      useReader(PROGRAM, { ...settings, staticHalt: true }, { sectionIdx: 2, blockIdx: 0, wordIdx: -1 }),
    );
    expect(result.current.snap.state).toBe('awaitStatic');
    expect(result.current.snap.awaitingStatic).toBe('<p>T</p>');
    expect(result.current.snap.view).toEqual({ sectionIdx: 2, blockIdx: 0, wordIdx: -1 });
    expect(result.current.snap.section?.heading).toBe('C');
  });

  it('битый initialView (несуществующая позиция) → idle, не throw', () => {
    const { result } = renderWithView({ sectionIdx: 99, blockIdx: 0, wordIdx: 0 });
    expect(result.current.snap.state).toBe('idle');
    expect(result.current.snap.section?.idx).toBe(0);
  });
});

describe('useReader: reduced motion + lifecycle', () => {
  it('prefers-reduced-motion → countdown-таймер не взводится, карточка countdown:false', () => {
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: true,
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    const { result } = renderHook(() => useReader(PROGRAM, settings));
    toBoundary(result.current.controls);
    expect(result.current.snap.awaitingSection).toEqual({ countdown: false });
    advance(COUNTDOWN_MS * 2);
    expect(result.current.snap.state).toBe('awaitSection');
    act(() => result.current.controls.toggle()); // ручной скип работает
    expect(result.current.snap.word?.text).toBe('red');
  });

  it('unmount: destroy движка — fake-timer-ов не остаётся (vitest self-exit)', () => {
    const { result } = renderHook(() => useReader(PROGRAM, settings));
    act(() => result.current.controls.toggle());
    advance(100);
    expect(vi.getTimerCount()).toBe(1); // движок
    cleanup();
    expect(vi.getTimerCount()).toBe(0);
    advance(10_000); // и после unmount ничего не «тикает»
  });

  it('unmount в awaitSection: countdown-таймер снят', () => {
    const { result } = renderHook(() => useReader(PROGRAM, settings));
    toBoundary(result.current.controls);
    expect(vi.getTimerCount()).toBe(1); // countdown
    cleanup();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('смена program: старый движок уничтожен, countdown сброшен, позиция — idle', () => {
    const { result, rerender } = renderHook(
      ({ p }: { p: ReadingProgram }) => useReader(p, settings),
      { initialProps: { p: PROGRAM } },
    );
    toBoundary(result.current.controls);
    expect(vi.getTimerCount()).toBe(1);
    act(() => rerender({ p: PROG_X }));
    expect(vi.getTimerCount()).toBe(0);
    expect(result.current.snap.state).toBe('idle');
    expect(result.current.snap.section).toEqual({ idx: 0, heading: 'X', total: 1 });
  });

  it('StrictMode (двойной mount-эффект) не ломает игру и не оставляет таймеров', () => {
    const wrapper = ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode>;
    const { result } = renderHook(() => useReader(PROGRAM, settings), { wrapper });
    act(() => result.current.controls.toggle());
    advance(500);
    expect(result.current.snap.word?.text).toBe('two');
    cleanup();
    expect(vi.getTimerCount()).toBe(0);
  });
});

// Находка ревью плана 3.5 №2 (MAJOR): смена boundary в настройках пересобирает
// program (новая идентичность), но НЕ меняет координаты блоков (контракт Reader:
// секция на каждый заголовок, boundary лишь флажит «останавливаться»). Сброс
// аккумулятора «Контент» на такой flip лишал пройденной статики навсегда —
// подпись «прошли при чтении» врала. Реальный remont Session (новый файл/mtime)
// стартует со свежих refs — это закреплено вторым тестом.
describe('useReader: «Контент» переживает boundary-пересборку (flip идентичности program)', () => {
  it('statics и ghost сохраняются при смене program-объекта', () => {
    const { result, rerender } = renderHook(
      ({ p }: { p: ReadingProgram }) => useReader(p, settings),
      { initialProps: { p: PROGRAM } },
    );
    act(() => result.current.controls.toggle()); // 'one' (буст 500 @300)
    advance(500); // 'two' (200)
    advance(200); // → граница B
    advance(COUNTDOWN_MS); // вход в B: 'red' (буст 500)
    advance(500); // 'green' (200)
    advance(200); // → граница C
    advance(COUNTDOWN_MS); // static passthrough → 'end' (буст)
    expect(result.current.snap.statics).toEqual([{ sectionIdx: 2, blockIdx: 0, label: 'code' }]);
    act(() => result.current.controls.stepBack()); // 'green' + ghost через static
    expect(result.current.snap.ghost).toBeTruthy();

    // boundary-flip: то же содержимое и координаты, другие break-флаги — новый объект
    const flipped = prog(
      sec('A', true, w('one', 'two')),
      sec('B', false, w('red', 'green')),
      sec('C', true, st('<p>T</p>'), w('end')),
    );
    act(() => rerender({ p: flipped }));
    expect(result.current.snap.statics).toEqual([{ sectionIdx: 2, blockIdx: 0, label: 'code' }]);
    expect(result.current.snap.ghost).toBeTruthy();
  });

  it('новый mount (remont Session: файл/mtime/restart) — аккумулятор пуст', () => {
    const { result } = renderHook(() => useReader(PROGRAM, settings));
    expect(result.current.snap.statics).toBeUndefined();
    expect(result.current.snap.ghost).toBeUndefined();
  });
});

/* ── приёмка 2026-11-14 B: jumpToSection — переход по главам (таб «Главы») ────
 * Контракт: engine.seek на первую ПОКАЗУЕМУЮ позицию секции (static-блок или
 * первое слово); после перехода сеанс СТОИТ (paused/awaitStatic), сам jump
 * играть не начинает (продолжение — Space читателя); пустая секция и индекс
 * вне диапазона — no-op без крэша, движок жив. */
describe('useReader: controls.jumpToSection (таб «Главы»)', () => {
  it('из середины игры — прыжок в B: paused на первом слове, позиция {1,0,0}', () => {
    const { result } = renderHook(() => useReader(PROGRAM, settings));
    act(() => result.current.controls.toggle()); // playing 'one' (boost 500 @300)
    act(() => result.current.controls.jumpToSection(1));
    expect(result.current.snap.state, 'после jump — пауза, а не игра').toBe('paused');
    expect(result.current.snap.word).toMatchObject({ text: 'red' });
    expect(result.current.snap.view).toEqual({ sectionIdx: 1, blockIdx: 0, wordIdx: 0 });
    expect(result.current.snap.section).toMatchObject({ idx: 1, heading: 'B' });
    advance(2000); // таймеров не осталось — с места не едет
    expect(result.current.snap.state).toBe('paused');
    expect(result.current.snap.word?.text).toBe('red');
  });

  it('секция начинается static-блоком → awaitStatic на его карточке (как после resume)', () => {
    const { result } = renderHook(() => useReader(PROGRAM, settings));
    act(() => result.current.controls.jumpToSection(2)); // C: (static '<p>T</p>', end)
    expect(result.current.snap.state).toBe('awaitStatic');
    expect(result.current.snap.awaitingStatic).toBe('<p>T</p>');
    expect(result.current.snap.view).toEqual({ sectionIdx: 2, blockIdx: 0, wordIdx: -1 });
    expect(result.current.snap.section).toMatchObject({ idx: 2, heading: 'C' });
  });

  it('пустая секция и индекс вне диапазона — no-op: позиция и состояние не тронуты', () => {
    const empty = prog(sec('A', false, w('one')), sec('Empty', false), sec('B', false, w('two')));
    const { result } = renderHook(() => useReader(empty, settings));
    act(() => result.current.controls.toggle()); // playing 'one'
    const view0 = result.current.snap.view;
    act(() => result.current.controls.jumpToSection(1)); // blocks: [] — некуда
    expect(result.current.snap.state).toBe('playing');
    expect(result.current.snap.view).toEqual(view0);
    act(() => result.current.controls.jumpToSection(99)); // нет такой главы
    expect(result.current.snap.state).toBe('playing');
    expect(result.current.snap.view).toEqual(view0);
    advance(500); // движок жив: 'one' досидел — no-op'ы игру не сломали
    expect(result.current.snap.word?.text).toBe('two');
  });

  it('jump в свою же секцию = «перечитать главу с начала» (seek на первое слово)', () => {
    const { result } = renderHook(() => useReader(PROGRAM, settings));
    act(() => result.current.controls.toggle());
    advance(700); // 'two' — стоим в секции A
    act(() => result.current.controls.jumpToSection(0));
    expect(result.current.snap.word).toMatchObject({ text: 'one' });
    expect(result.current.snap.state).toBe('paused');
  });
});
