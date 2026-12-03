import { describe, it, expect, vi, afterEach } from 'vitest';
import { RsvpEngine } from './engine';
import { buildReadingProgram } from './buildProgram';
import type { ReadingProgram, Word } from './types';

const mk = (texts: string[]): Word[] => texts.map((t) => ({ text: t, pauseAfter: 1 }));

function program(): ReadingProgram {
  return {
    sections: [
      { heading: null, level: 0, break: false, blocks: [{ kind: 'words', words: mk(['a', 'b']) }] },
      { heading: 'S1', level: 1, break: true, blocks: [{ kind: 'words', words: mk(['c', 'd']) }] },
    ],
    references: [],
    meta: { title: 't', wordCount: 4 },
  };
}

const words = (e: RsvpEngine) => { const seen: string[] = []; e.on((ev) => { if (ev.type === 'word') seen.push(ev.word.text); }); return seen; };

afterEach(() => vi.useRealTimers());

describe('RsvpEngine playback', () => {
  it('600 wpm без авто-тайминга: 100ms/слово (первое — capture-буст 250ms), play emits сразу', () => {
    vi.useFakeTimers();
    const e = new RsvpEngine(program(), { wpm: 600, autoTiming: false });
    const seen = words(e);
    e.play();
    expect(seen).toEqual(['a']);
    vi.advanceTimersByTime(250); expect(seen).toEqual(['a', 'b']); // 'a' — §10 capture-буст 250ms
    vi.advanceTimersByTime(100);
    expect(e.state).toBe('awaitSection'); // следующая секция с break=true; граница — после полного интервала 'b'
    vi.advanceTimersByTime(500); expect(seen).toEqual(['a', 'b']); // стоит
    e.destroy();
  });

  it('autoTiming множит базовый интервал на pauseAfter', () => {
    vi.useFakeTimers();
    const p = program();
    const w0 = p.sections[0].blocks[0];
    if (w0.kind === 'words') w0.words[0].pauseAfter = 2;
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: true });
    expect(e.msFor({ text: 'x', pauseAfter: 2 })).toBe(200);
    expect(e.msFor({ text: 'x', pauseAfter: 1 })).toBe(100);
    const seen = words(e); // слушатель до play — иначе утверждения ничего не проверяют
    e.play(); // 'a' → 600 wpm база 100ms × pauseAfter 2 = 200ms, но §10 держит ≥250ms
    expect(seen).toEqual(['a']);
    vi.advanceTimersByTime(240); expect(seen).toEqual(['a']);
    vi.advanceTimersByTime(10); expect(seen).toEqual(['a', 'b']);
    e.destroy();
  });

  it('секция без break проходится без остановки', () => {
    vi.useFakeTimers();
    const p = program();
    p.sections[1].break = false;
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false });
    const seen = words(e);
    e.play();
    vi.advanceTimersByTime(600); // 250 (capture-буст 'a') + 100 + 100 + 100
    expect(seen).toEqual(['a', 'b', 'c', 'd']);
    expect(e.state).toBe('done');
    e.destroy();
  });

  it('staticHalt:true (рубильник) — static-блок останавливает и пропускается toggle', () => {
    vi.useFakeTimers();
    const p = program();
    p.sections[0].blocks.push({ kind: 'static', html: '<table/>' });
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false, staticHalt: true });
    e.play();
    vi.advanceTimersByTime(400); // 'a' 250ms (§10) + 'b' 100ms, далее static
    expect(e.state).toBe('awaitStatic');
    e.toggle();
    expect(e.state).toBe('awaitSection'); // следом идёт break-секция — сначала граница
    e.toggle();
    expect(e.state).toBe('playing'); // вошли в 'c'
    e.destroy();
  });

  it('sectionStart эмитится при входе в break-секцию после toggle', () => {
    vi.useFakeTimers();
    const e = new RsvpEngine(program(), { wpm: 600, autoTiming: false });
    const seen: number[] = [];
    e.on((ev) => { if (ev.type === 'sectionStart') seen.push(ev.sectionIdx); });
    e.play();
    expect(seen).toEqual([0]); // play из idle входит в секцию 0
    vi.advanceTimersByTime(400); // 'a' 250ms (§10) + 'b' 100ms → awaitSection
    e.toggle();
    expect(seen).toEqual([0, 1]); // ровно один sectionStart на входе в break-секцию
    e.destroy();
  });
});

describe('RsvpEngine controls', () => {
  it('↑/↓ семантика: setWpm(425) clamp к 50-1200 с округлением к 25', () => {
    const e = new RsvpEngine(program(), { wpm: 600, autoTiming: false });
    e.setWpm(1500); expect(e.wpm).toBe(1200);
    e.setWpm(10); expect(e.wpm).toBe(50);
    e.setWpm(411); expect(e.wpm).toBe(400);
    e.destroy();
  });

  it('смена wpm на лету меняет длительность следующих слов', () => {
    vi.useFakeTimers();
    const e = new RsvpEngine(program(), { wpm: 600, autoTiming: false });
    const seen = words(e); // подписка до play
    e.play(); // 'a' → взведён таймер 250ms (§10 capture-буст при 600 wpm)
    e.setWpm(300); // следующий интервал считается уже от 300 wpm = 200ms
    vi.advanceTimersByTime(250);
    expect(seen).toEqual(['a', 'b']); // старый таймер 'a' сработал как был
    vi.advanceTimersByTime(100);
    expect(e.state).toBe('playing'); // 'b' держится 200ms, а не 100ms
    vi.advanceTimersByTime(100);
    expect(e.state).toBe('awaitSection'); // 'c' не начался
    e.destroy();
  });

  it('restartSection возвращает на первое слово секции, сохраняя playing', () => {
    vi.useFakeTimers();
    const e = new RsvpEngine(program(), { wpm: 600, autoTiming: false });
    e.play();
    vi.advanceTimersByTime(250); // 'b' ('a' держится 250ms — §10 capture-буст)
    const seen = words(e); // подписка ДО restartSection — иначе emit не виден
    e.restartSection();
    expect(seen).toEqual(['a']);
    expect(e.state).toBe('playing');
    e.destroy();
  });

  it('stepBack при паузе идёт на предыдущее слово', () => {
    vi.useFakeTimers();
    const e = new RsvpEngine(program(), { wpm: 600, autoTiming: false });
    e.play();
    vi.advanceTimersByTime(250); // 'b' ('a' держится 250ms — §10 capture-буст)
    e.pause();
    const seen = words(e);
    e.stepBack();
    expect(seen).toEqual(['a']);
    expect(e.state).toBe('paused');
    e.destroy();
  });

  it('pause→toggle продолжает с текущего слова', () => {
    vi.useFakeTimers();
    const e = new RsvpEngine(program(), { wpm: 600, autoTiming: false });
    e.play(); // 'a'
    e.pause();
    const seen = words(e);
    e.toggle();
    expect(seen).toEqual(['a']); // продолжаем с текущего слова, а не со следующего
    vi.advanceTimersByTime(250); // resume из паузы — capture-буст (§10)
    expect(seen).toEqual(['a', 'b']);
    expect(e.state).toBe('playing');
    vi.advanceTimersByTime(100);
    expect(e.state).toBe('awaitSection'); // дошли до границы после 'b'
    e.destroy();
  });

  it('play() из awaitStatic/awaitSection продолжает, а не роняет движок (staticHalt)', () => {
    vi.useFakeTimers();
    const p = program();
    p.sections[0].blocks.push({ kind: 'static', html: '<table/>' });
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false, staticHalt: true });
    e.play();
    vi.advanceTimersByTime(400); // 'a' 250ms (§10) + 'b' 100ms → static
    expect(e.state).toBe('awaitStatic');
    expect(() => e.play()).not.toThrow(); // pos — static-view, showCurrent() на нём падает
    expect(e.state).toBe('awaitSection'); // следующий шаг после static — break-секция
    e.play();
    expect(e.state).toBe('playing');
    e.destroy();
  });
});

describe('RsvpEngine: review round 1 — пустые break-секции (C1)', () => {
  it('C1: пустые break-секции в начале — play() входит в первую секцию с контентом', () => {
    vi.useFakeTimers();
    const p = buildReadingProgram('# A\n\n## B\n\n# C\none two');
    expect(p.sections.map((s) => s.blocks.length)).toEqual([0, 0, 1]);
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false });
    const seen: string[] = []; const started: number[] = [];
    e.on((ev) => { if (ev.type === 'word') seen.push(ev.word.text); else if (ev.type === 'sectionStart') started.push(ev.sectionIdx); });
    e.play(); // пустые секции A, B — проходим насквозь, входим в C
    expect(seen).toEqual(['one']);
    expect(started).toEqual([2]);
    vi.advanceTimersByTime(250); expect(seen).toEqual(['one', 'two']); // 'one' — capture-буст (§10)
    vi.advanceTimersByTime(100); expect(e.state).toBe('done');
    e.destroy();
  });

  it('C1: пустая break-секция в середине — toggle не зацикливается', () => {
    vi.useFakeTimers();
    const p = buildReadingProgram('alpha\n\n## Empty\n\n## Real\nbeta');
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false });
    const seen: string[] = [];
    e.on((ev) => { if (ev.type === 'word') seen.push(ev.word.text); });
    e.play(); // 'alpha'
    expect(seen).toEqual(['alpha']);
    vi.advanceTimersByTime(250); // capture-буст первого слова (§10)
    expect(e.state).toBe('awaitSection'); // граница следующей НЕПУСТОЙ break-секции
    e.toggle();
    expect(e.state).toBe('playing');
    expect(seen).toEqual(['alpha', 'beta']);
    vi.advanceTimersByTime(250); // 'beta' — первое слово после границы, capture-буст (§10)
    expect(e.state).toBe('done');
    e.destroy();
  });
});

describe('RsvpEngine: review round 1 — sectionStart при входе через static (I1)', () => {
  it('I1 (staticHalt): вход в break-секцию, начинающуюся со static, эмитит sectionStart один раз', () => {
    vi.useFakeTimers();
    const p = program();
    p.sections[1].blocks.unshift({ kind: 'static', html: '<table/>' });
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false, staticHalt: true });
    const started: number[] = [];
    e.on((ev) => { if (ev.type === 'sectionStart') started.push(ev.sectionIdx); });
    e.play(); // 'a' → sectionStart(0)
    vi.advanceTimersByTime(500); // 'a' 250ms (§10) + 'b' 100ms → граница секции 1
    expect(e.state).toBe('awaitSection');
    e.toggle(); // входим в секцию 1 через static-карточку
    expect(e.state).toBe('awaitStatic');
    expect(started).toEqual([0, 1]); // раньше sectionStart(1) не было вовсе
    e.toggle(); // сквозь static → 'c'
    expect(started).toEqual([0, 1]); // ровно один emit на вход в секцию
    expect(e.state).toBe('playing');
    e.destroy();
  });
});

describe('RsvpEngine: review round 1 — ре-ентранность слушателей (I2)', () => {
  it('I2: pause() из слушателя на событии word не оставляет живого таймера', () => {
    vi.useFakeTimers();
    const e = new RsvpEngine(program(), { wpm: 600, autoTiming: false });
    const seen: string[] = [];
    e.on((ev) => { if (ev.type === 'word') { seen.push(ev.word.text); if (seen.length === 1) e.pause(); } });
    e.play();
    expect(seen).toEqual(['a']);
    expect(e.state).toBe('paused');
    vi.advanceTimersByTime(5000);
    expect(seen).toEqual(['a']); // без фикса движок доходил до границы
    expect(e.state).toBe('paused');
    e.destroy();
  });

  it('I2: destroy() из слушателя гасит цепочку таймеров', () => {
    vi.useFakeTimers();
    const e = new RsvpEngine(program(), { wpm: 600, autoTiming: false });
    const seen: string[] = [];
    e.on((ev) => { if (ev.type === 'word') { seen.push(ev.word.text); if (seen.length === 1) e.destroy(); } });
    e.play();
    expect(seen).toEqual(['a']);
    vi.advanceTimersByTime(5000);
    expect(e.state).toBe('playing'); // без фикса chain доходил до 'done'
    e.destroy();
  });
});

describe('RsvpEngine: review round 1 — шаги через границы секций (I3)', () => {
  it('I3: stepForward проходит break-границу на первое слово следующей секции', () => {
    vi.useFakeTimers();
    const e = new RsvpEngine(program(), { wpm: 600, autoTiming: false });
    const seen = words(e);
    const started: number[] = [];
    e.on((ev) => { if (ev.type === 'sectionStart') started.push(ev.sectionIdx); });
    e.play(); // 'a'
    e.stepForward(); expect(seen).toEqual(['a', 'b']);
    e.stepForward(); // граница sections[1] (break) — не останавливаемся на карточке, сразу 'c'
    expect(e.state).toBe('paused');
    expect(seen).toEqual(['a', 'b', 'c']);
    expect(started).toEqual([0, 1]);
    e.stepForward(); expect(seen).toEqual(['a', 'b', 'c', 'd']);
    e.stepForward(); expect(e.state).toBe('done'); // за последним словом — финиш
    e.destroy();
  });

  it('I3: stepForward из awaitSection входит в следующую секцию', () => {
    vi.useFakeTimers();
    const e = new RsvpEngine(program(), { wpm: 600, autoTiming: false });
    const seen = words(e);
    e.play();
    vi.advanceTimersByTime(400); // 'a' 250ms (§10) + 'b' 100ms → awaitSection
    expect(e.state).toBe('awaitSection');
    e.stepForward();
    expect(e.state).toBe('paused');
    expect(seen).toEqual(['a', 'b', 'c']);
    e.destroy();
  });

  // polish task 5 (план 3/4): из idle pos {0,0,0} НЕ «показан» — scanForward
  // поверх него шагал бы на второе слово и первое терялся. Контракт: шаг из
  // idle показывает ПЕРВОЕ showable слово (goToStep(firstShowable(0), false)).
  it('stepForward из idle показывает ПЕРВОЕ слово, state=paused, без таймера', () => {
    vi.useFakeTimers();
    const e = new RsvpEngine(program(), { wpm: 600, autoTiming: false });
    const seen = words(e);
    e.stepForward();
    expect(seen).toEqual(['a']); // не 'b' — первое слово не съедаем
    expect(e.state).toBe('paused');
    expect(vi.getTimerCount()).toBe(0);
    e.stepForward(); // второй шаг — обычный scanForward от показанной позиции
    expect(seen).toEqual(['a', 'b']);
    e.destroy();
  });

  // final review 4 (28fd89d): stepForward from idle показывал слово секции 0,
  // но НЕ эмитил sectionStart(0) — асимметрия с play(), UI-зеркало (useReader)
  // оставалось без события входа. Контракт: stepForward-from-idle эмитит ровно
  // как play(): один sectionStart на секцию входа, без двойных эмитов.
  it('stepForward из idle эмитит sectionStart(0) — как play() (без двойного эмитов)', () => {
    vi.useFakeTimers();
    const e = new RsvpEngine(program(), { wpm: 600, autoTiming: false });
    const started: number[] = [];
    e.on((ev) => { if (ev.type === 'sectionStart') started.push(ev.sectionIdx); });
    e.stepForward();
    expect(started).toEqual([0]);
    e.stepForward(); // 'b' — та же секция, повторного sectionStart быть не должно
    expect(started).toEqual([0]);
    e.destroy();
  });

  it('stepForward из idle: секция 0 с break — НЕ двойной эмит (только [0])', () => {
    vi.useFakeTimers();
    const p = program();
    p.sections[0].break = true;
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false });
    const started: number[] = [];
    e.on((ev) => { if (ev.type === 'sectionStart') started.push(ev.sectionIdx); });
    e.stepForward();
    expect(started).toEqual([0]); // явный эмит входа; goToStep не должен дублировать
    e.destroy();
  });

  it('stepForward из idle: пустая стартовая секция → ровно один sectionStart(<idx>) входа', () => {
    vi.useFakeTimers();
    const p = program();
    p.sections.unshift({ heading: 'EMPTY', level: 1, break: true, blocks: [] });
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false });
    const started: number[] = [];
    e.on((ev) => { if (ev.type === 'sectionStart') started.push(ev.sectionIdx); });
    e.stepForward();
    expect(started).toEqual([1]); // enterSection сам даёт эмит для idx !== 0
    e.destroy();
  });

  it('stepForward из idle (staticHalt): статика в секции 0 → sectionStart(0) один раз (awaitStatic)', () => {
    vi.useFakeTimers();
    const p = program();
    p.sections[0].blocks.unshift({ kind: 'static', html: '<table/>' });
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false, staticHalt: true });
    const started: number[] = [];
    e.on((ev) => { if (ev.type === 'sectionStart') started.push(ev.sectionIdx); });
    e.stepForward();
    expect(e.state).toBe('awaitStatic');
    expect(started).toEqual([0]);
    e.destroy();
  });

  it('stepForward из idle: пустая стартовая секция проходится насквозь (firstShowable)', () => {
    vi.useFakeTimers();
    const p = program();
    p.sections.unshift({ heading: 'EMPTY', level: 1, break: true, blocks: [] });
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false });
    const seen = words(e);
    e.stepForward();
    expect(seen).toEqual(['a']); // секция 0 пуста → вход в первое showable
    expect(e.state).toBe('paused');
    e.destroy();
  });

  // план 3.5 T2: passthrough-дефолт — шаг перешагивает static (решение №5)
  it('stepForward из idle: статика первым блоком → перешагивает, показывает первое слово', () => {
    vi.useFakeTimers();
    const p = program();
    p.sections[0].blocks.unshift({ kind: 'static', html: '<table/>' });
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false });
    const seen = words(e);
    const passes: string[] = [];
    e.on((ev) => { if (ev.type === 'staticPass') passes.push(`${ev.view.sectionIdx}.${ev.view.blockIdx}:${ev.label}`); });
    e.stepForward();
    expect(e.state).toBe('paused');
    expect(seen).toEqual(['a']); // static не кадр, но событие о нём есть
    expect(passes).toEqual(['0.0:table']);
    e.destroy();
  });

  it('stepForward из idle на пустой программе → done, не бросает', () => {
    const p = buildReadingProgram('# A\n\n## B');
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false });
    expect(() => e.stepForward()).not.toThrow();
    expect(e.state).toBe('done');
    e.destroy();
  });

  it('I3: stepBack через границу — в предыдущую секцию на её последнее слово', () => {
    vi.useFakeTimers();
    const e = new RsvpEngine(program(), { wpm: 600, autoTiming: false });
    const seen = words(e);
    e.play(); // 'a'
    vi.advanceTimersByTime(400); // 'a' 250ms (§10) + 'b' 100ms → awaitSection
    expect(e.state).toBe('awaitSection');
    e.toggle(); // 'c'
    expect(seen).toEqual(['a', 'b', 'c']);
    e.pause();
    e.stepBack(); expect(seen).toEqual(['a', 'b', 'c', 'b']);
    expect(e.state).toBe('paused');
    e.stepBack(); expect(seen).toEqual(['a', 'b', 'c', 'b', 'a']);
    e.stepBack(); expect(seen).toEqual(['a', 'b', 'c', 'b', 'a']); // за первым словом — no-op
    expect(e.state).toBe('paused');
    e.destroy();
  });

  it('I3: stepBack через пустую секцию попадает в предыдущую НЕПУСТУЮ', () => {
    vi.useFakeTimers();
    const p = program();
    p.sections.splice(1, 0, { heading: 'EMPTY', level: 2, break: true, blocks: [] });
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false });
    const seen = words(e);
    e.play(); // 'a'
    e.seek(2, 0, 0); // 'c' — секция 1 пуста
    expect(seen).toEqual(['a', 'c']);
    e.stepBack();
    expect(seen).toEqual(['a', 'c', 'b']);
    e.destroy();
  });
});

describe('RsvpEngine: review round 1 — пустая программа (I4)', () => {
  it('I4: play() на пустой программе → finished+done, контролы не бросают', () => {
    vi.useFakeTimers();
    const p = buildReadingProgram('');
    expect(p.sections).toEqual([]);
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false });
    let finished = 0;
    e.on((ev) => { if (ev.type === 'finished') finished++; });
    expect(() => e.play()).not.toThrow();
    expect(e.state).toBe('done');
    expect(finished).toBe(1);
    expect(() => {
      e.toggle(); e.pause(); e.stepForward(); e.stepBack();
      e.restartSection(); e.seek(0, 0, 0); e.setWpm(500); e.destroy();
    }).not.toThrow();
    expect(e.state).toBe('done');
  });

  it('I4: программа только из заголовков (пустые секции) — play() завершает', () => {
    const p = buildReadingProgram('# A\n\n## B');
    expect(p.sections.length).toBeGreaterThan(0);
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false });
    e.play();
    expect(e.state).toBe('done');
    e.destroy();
  });
});

// ============ FINAL-WAVE: N1 clampWpm(NaN), B3 resume на static через progress ============
import { clampWpm } from './engine';
import { serializeProgress, deserializeProgress } from './progress';

describe('FINAL-WAVE N1: clampWpm', () => {
  it('NaN → 50, а не NaN (иначе setTimeout(NaN) = 0 мс и чтение несётся)', () => {
    expect(clampWpm(NaN)).toBe(50);
    expect(Number.isNaN(clampWpm(NaN))).toBe(false);
    expect(clampWpm(Infinity)).toBe(1200);
    expect(clampWpm(-Infinity)).toBe(50);
    const e = new RsvpEngine(program(), { wpm: NaN, autoTiming: false });
    expect(e.wpm).toBe(50);
    e.setWpm(NaN);
    expect(e.wpm).toBe(50);
    e.destroy();
  });
  it('обычные значения clamp/round как раньше', () => {
    expect(clampWpm(0)).toBe(50);
    expect(clampWpm(411)).toBe(400);
    expect(clampWpm(5000)).toBe(1200);
  });
});

describe('FINAL-WAVE B3: сохранение/восстановление на static-блоке', () => {
  it('view статичного блока движка проходит progress round-trip и seek встаёт в awaitStatic', () => {
    vi.useFakeTimers();
    const p = buildReadingProgram('word one\n\n| a |\n|---|\n| 1 |\n\n# H\n\ntext two\n');
    // sections[0]: [words, static] — позиция static = { 0, 1, wordIdx: -1 }
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false, staticHalt: true });
    e.play();
    vi.advanceTimersByTime(10000);
    expect(e.state).toBe('awaitStatic');
    const view = { sectionIdx: 0, blockIdx: 1, wordIdx: -1 };
    const saved = serializeProgress({
      path: 'a.md', mtimeMs: 1, view, wpm: 600, updatedAt: new Date().toISOString(),
    });
    const restored = deserializeProgress(saved);
    expect(restored).not.toBeNull();
    const e2 = new RsvpEngine(p, { wpm: 600, autoTiming: false });
    e2.seek(restored!.view.sectionIdx, restored!.view.blockIdx, restored!.view.wordIdx);
    expect(e2.state).toBe('awaitStatic');
    e2.toggle(); // статичка пройдена → граница H
    expect(e2.state).toBe('awaitSection');
    e.destroy();
    e2.destroy();
  });
});

// ============ План 3.5 T2: static passthrough + ghost (решения №5/№7) ============
describe('RsvpEngine: static passthrough (staticHalt:false — дефолт)', () => {
  it('play через static не встаёт: эмит staticPass {view,label} и продолжение', () => {
    vi.useFakeTimers();
    const p = program();
    p.sections[0].blocks.push({ kind: 'static', html: '<table><tr><td>1</td></tr></table>' });
    p.sections[1].break = false;
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false }); // дефолт: без opts
    const seen = words(e);
    const passes: { sectionIdx: number; blockIdx: number; label?: string }[] = [];
    e.on((ev) => { if (ev.type === 'staticPass') passes.push({ ...ev.view, label: ev.label }); });
    e.play();
    vi.advanceTimersByTime(2000);
    expect(e.state).toBe('done'); // нигде не остановились
    expect(seen).toEqual(['a', 'b', 'c', 'd']);
    expect(passes).toEqual([{ sectionIdx: 0, blockIdx: 1, wordIdx: -1, label: 'table' }]);
    e.destroy();
  });
  it('label: <table…> → table, <pre>/<code> → code', () => {
    vi.useFakeTimers();
    const p = program();
    p.sections[0].blocks.push({ kind: 'static', html: '<pre><code>x=1</code></pre>' });
    p.sections[1].break = false;
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false });
    const labels: (string | undefined)[] = [];
    e.on((ev) => { if (ev.type === 'staticPass') labels.push(ev.label); });
    e.play();
    vi.advanceTimersByTime(2000);
    expect(labels).toEqual(['code']);
    e.destroy();
  });
  it('несколько static подряд и static перед границей — все проглочены, guard от бесконечности', () => {
    vi.useFakeTimers();
    const p = program();
    p.sections[0].blocks.push({ kind: 'static', html: '<table/>' }, { kind: 'static', html: '<pre/>' });
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false });
    const passes: number[] = [];
    e.on((ev) => { if (ev.type === 'staticPass') passes.push(ev.view.blockIdx); });
    e.play();
    vi.advanceTimersByTime(2000);
    expect(passes).toEqual([1, 2]);
    expect(e.state).toBe('awaitSection'); // за хвостовой статикой — граница секции 1
    e.destroy();
  });
  it('документ только из static: play → finished, без зависания', () => {
    vi.useFakeTimers();
    const p: ReadingProgram = {
      sections: [{ heading: null, level: 0, break: false, blocks: [{ kind: 'static', html: '<table/>' }] }],
      references: [], meta: { title: 't', wordCount: 0 },
    };
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false });
    let finished = 0; const passes: unknown[] = [];
    e.on((ev) => { if (ev.type === 'finished') finished++; if (ev.type === 'staticPass') passes.push(ev.view); });
    expect(() => e.play()).not.toThrow();
    expect(passes).toHaveLength(1);
    expect(e.state).toBe('done');
    expect(finished).toBe(1);
    e.destroy();
  });
  it('stepForward вперёд через static перешагивает (I3): статика НЕ позиция, следующий stop — по nextStep', () => {
    vi.useFakeTimers();
    const p = program();
    p.sections[0].blocks.push({ kind: 'static', html: '<table/>' });
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false });
    const seen = words(e);
    const passes: number[] = [];
    e.on((ev) => { if (ev.type === 'staticPass') passes.push(ev.view.blockIdx); });
    e.play(); // 'a'
    e.stepForward(); // 'b'
    e.stepForward(); // static перешагнут (staticPass), за ним break-граница → awaitSection
    expect(seen).toEqual(['a', 'b']);
    expect(passes).toEqual([1]);
    expect(e.state).toBe('awaitSection');
    e.stepForward(); // граница тоже перешагивается шагом → 'c'
    expect(seen).toEqual(['a', 'b', 'c']);
    e.destroy();
  });
  it.each([true, false])('после шага через static в конце секции toggle открывает следующую (idle=%s)', (idle) => {
    vi.useFakeTimers();
    const p = program();
    if (idle) p.sections[0].blocks = [];
    p.sections[0].blocks.push({ kind: 'static', html: '<table/>' });
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false });
    const seen = words(e);
    if (!idle) e.seek(0, 0, 1);
    e.stepForward();
    expect(e.state).toBe('awaitSection');
    e.toggle();
    expect(e.state).toBe('playing');
    expect(seen.at(-1)).toBe('c');
    e.destroy();
  });
  it('stepBack назад через пропущенный static: ghost-событие с view, позиция — предыдущее слово', () => {
    vi.useFakeTimers();
    const p = program();
    p.sections[0].blocks.splice(1, 0, { kind: 'static', html: '<table/>' }); // words(a,b), static
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false });
    const seen = words(e);
    const ghosts: { sectionIdx: number; blockIdx: number; wordIdx: number }[] = [];
    e.on((ev) => { if (ev.type === 'ghost') ghosts.push(ev.view); });
    e.play(); // 'a'
    e.pause(); // static уже пройден passthrough'ом? нет — 'a' показан, пауза
    e.seek(1, 0, 0); // 'c' в секции 1 — назад перешагиваем static(0,1) и границу
    e.stepBack();
    expect(ghosts).toEqual([{ sectionIdx: 0, blockIdx: 1, wordIdx: -1 }]);
    expect(seen.slice(-1)).toEqual(['b']); // position — предыдущее НЕ static слово
    expect(e.state).toBe('paused');
    e.destroy();
  });
  it('passthrough: вход в break-секцию со static первым — sectionStart ровно раз, сразу играем «c»', () => {
    vi.useFakeTimers();
    const p = program();
    p.sections[1].blocks.unshift({ kind: 'static', html: '<table/>' });
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false });
    const seen = words(e);
    const started: number[] = [];
    e.on((ev) => { if (ev.type === 'sectionStart') started.push(ev.sectionIdx); });
    e.play(); // 'a'
    vi.advanceTimersByTime(1000); // 'a'+'b' → awaitSection (граница секции 1)
    expect(e.state).toBe('awaitSection');
    e.toggle(); // static проглочен, сразу 'c'
    expect(started).toEqual([0, 1]);
    expect(seen).toEqual(['a', 'b', 'c']);
    expect(e.state).toBe('playing');
    e.destroy();
  });
  it('staticHalt:true — старое поведение сохранено: play встаёт в awaitStatic (см. также тесты выше)', () => {
    vi.useFakeTimers();
    const p = program();
    p.sections[0].blocks.push({ kind: 'static', html: '<table/>' });
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false, staticHalt: true });
    const passes: unknown[] = [];
    e.on((ev) => { if (ev.type === 'staticPass') passes.push(ev); });
    e.play();
    vi.advanceTimersByTime(1000);
    expect(e.state).toBe('awaitStatic');
    expect(passes).toEqual([]); // passthrough-событий при halt нет
    e.destroy();
  });
});

// ============ Task 1 (plan 2): capture-boost первого слова (§10) ============
describe('RsvpEngine: capture-boost (§10)', () => {
  type Shown = { t: string; ms: number };
  const shown = (e: RsvpEngine): Shown[] => {
    const out: Shown[] = [];
    e.on((ev) => { if (ev.type === 'word') out.push({ t: ev.word.text, ms: ev.ms }); });
    return out;
  };

  it('play() из idle: первое слово ×2.5 (250ms при 600wpm), следующее — 100ms', () => {
    vi.useFakeTimers();
    const e = new RsvpEngine(program(), { wpm: 600, autoTiming: false });
    const s = shown(e);
    e.play();
    expect(s).toEqual([{ t: 'a', ms: 250 }]);
    vi.advanceTimersByTime(249); expect(s.length).toBe(1); // реально держим 250ms
    vi.advanceTimersByTime(1);
    expect(s).toEqual([{ t: 'a', ms: 250 }, { t: 'b', ms: 100 }]);
    e.destroy();
  });

  it('toggle() из idle == play(): тоже с бустом', () => {
    vi.useFakeTimers();
    const e = new RsvpEngine(program(), { wpm: 600, autoTiming: false });
    const s = shown(e);
    e.toggle();
    expect(s).toEqual([{ t: 'a', ms: 250 }]);
    e.destroy();
  });

  it('вход в новую секцию из awaitSection: первое слово 250ms, следующее 100ms', () => {
    vi.useFakeTimers();
    const e = new RsvpEngine(program(), { wpm: 600, autoTiming: false });
    const s = shown(e);
    e.play();
    vi.advanceTimersByTime(1000);
    expect(e.state).toBe('awaitSection');
    e.toggle();
    expect(s.slice(-1)).toEqual([{ t: 'c', ms: 250 }]);
    vi.advanceTimersByTime(249); expect(s.length).toBe(3);
    vi.advanceTimersByTime(1); expect(s.slice(-1)).toEqual([{ t: 'd', ms: 100 }]);
    e.destroy();
  });

  it('resume из paused: ТЕ ЖЕ слово перепоказано с бустом один раз, дальше 100ms', () => {
    vi.useFakeTimers();
    const e = new RsvpEngine(program(), { wpm: 600, autoTiming: false });
    const s = shown(e);
    e.play(); // 'a' 250ms
    vi.advanceTimersByTime(250); // 'b' 100ms
    expect(s).toEqual([{ t: 'a', ms: 250 }, { t: 'b', ms: 100 }]);
    e.pause();
    e.toggle();
    expect(s).toEqual([{ t: 'a', ms: 250 }, { t: 'b', ms: 100 }, { t: 'b', ms: 250 }]);
    vi.advanceTimersByTime(250);
    expect(e.state).toBe('awaitSection'); // буст израсходован: 'b' не повторился снова
    e.destroy();
  });

  it('resume из awaitStatic: первое показанное слово с бустом (staticHalt)', () => {
    vi.useFakeTimers();
    const p = program();
    p.sections[1].break = false; // иначе следующим шагом встанет граница
    p.sections[0].blocks.push({ kind: 'static', html: '<table/>' });
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false, staticHalt: true });
    const s = shown(e);
    e.play();
    vi.advanceTimersByTime(1000);
    expect(e.state).toBe('awaitStatic');
    e.toggle();
    expect(s.slice(-1)).toEqual([{ t: 'c', ms: 250 }]);
    vi.advanceTimersByTime(250);
    expect(s.slice(-1)).toEqual([{ t: 'd', ms: 100 }]);
    e.destroy();
  });

  it('seek()/restartSection() — SPA-перепоказы, БЕЗ буста', () => {
    vi.useFakeTimers();
    const e = new RsvpEngine(program(), { wpm: 600, autoTiming: false });
    const s = shown(e);
    e.play();
    e.pause();
    e.seek(1, 0, 1); // 'd'
    expect(s.slice(-1)).toEqual([{ t: 'd', ms: 100 }]);
    e.restartSection(); // 'c'
    expect(s.slice(-1)).toEqual([{ t: 'c', ms: 100 }]);
    e.destroy();
  });

  it('msFor() чист (вызов UI не съедает буст)', () => {
    vi.useFakeTimers();
    const e = new RsvpEngine(program(), { wpm: 600, autoTiming: false });
    const w = { text: 'a', pauseAfter: 1 };
    expect(e.msFor(w)).toBe(100);
    expect(e.msFor(w)).toBe(100);
    const s = shown(e);
    e.play();
    expect(s).toEqual([{ t: 'a', ms: 250 }]);
    expect(e.msFor(w)).toBe(100);
    e.destroy();
  });

  it('boost = max(обычный ms, 2.5×база): авто-множитель pauseAfter=4 не укорачивается', () => {
    vi.useFakeTimers();
    const p = program();
    const blk = p.sections[0].blocks[0];
    if (blk.kind === 'words') { blk.words[0].pauseAfter = 4; blk.words[1].pauseAfter = 2; }
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: true });
    const s = shown(e);
    e.play();
    expect(s).toEqual([{ t: 'a', ms: 400 }]); // 400 > 250 — длиннее выигрывает
    vi.advanceTimersByTime(400);
    expect(s.slice(-1)).toEqual([{ t: 'b', ms: 200 }]); // буст израсходован: чистый авто-множитель
    vi.advanceTimersByTime(200);
    expect(e.state).toBe('awaitSection');
    e.destroy();
  });

  it('буст ровно один: три слова после старта = 250, 100, 100', () => {
    vi.useFakeTimers();
    const p: ReadingProgram = {
      sections: [{ heading: null, level: 0, break: false, blocks: [{ kind: 'words', words: mk(['a', 'b', 'c']) }] }],
      references: [], meta: { title: 't', wordCount: 3 },
    };
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false });
    const s = shown(e);
    e.play();
    vi.advanceTimersByTime(450);
    expect(s).toEqual([{ t: 'a', ms: 250 }, { t: 'b', ms: 100 }, { t: 'c', ms: 100 }]);
    expect(e.state).toBe('done');
    e.destroy();
  });

  it('буст не теряется на карточке: resume из awaitStatic, упирающимся в границу (staticHalt)', () => {
    vi.useFakeTimers();
    const p = program();
    p.sections[0].blocks.push({ kind: 'static', html: '<table/>' });
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false, staticHalt: true });
    const s = shown(e);
    e.play();
    vi.advanceTimersByTime(1000); // 'a' 250 + 'b' 100 → static
    expect(e.state).toBe('awaitStatic');
    e.toggle();
    expect(e.state).toBe('awaitSection'); // за карточкой граница — слово ещё не показано
    expect(e.msFor({ text: 'x', pauseAfter: 1 })).toBe(100); // pending boost не виден в msFor
    e.toggle();
    expect(s.slice(-1)).toEqual([{ t: 'c', ms: 250 }]); // и не потерялся
    e.destroy();
  });
});

// ============ Spec §4: цепочка setTimeout со склейкой по performance.now (drift-free) ============
// vi.useFakeTimers() фейкает performance.now тем же Clock'ом, поэтому «опоздание»
// планировщика моделируем независимой виртуальной переменной virt через spy на now().
describe('RsvpEngine: drift-free chain (spec §4)', () => {
  /** ставит spy на performance.now (virt) и на setTimeout (сбор delay'ев без искажения таймеров) */
  function spyClock() {
    let virt = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => virt);
    const fakeST = globalThis.setTimeout;
    const delays: number[] = [];
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((cb: (...a: any[]) => void, ms?: number) => {
      delays.push(ms ?? 0);
      return fakeST(cb, ms);
    }) as typeof setTimeout);
    return { set virt(v: number) { virt = v; }, delays };
  }

  it('опоздавший callback: следующий таймер взводится на dueAt − now, а не на полный интервал', () => {
    vi.useFakeTimers();
    const clk = spyClock();
    const e = new RsvpEngine(program(), { wpm: 600, autoTiming: false });
    const seen = words(e);
    e.play(); // 'a': dueAt = 0 + 250 (capture-буст)
    expect(clk.delays).toEqual([250]);
    clk.virt = 290; // callback 'a' arrives 40ms late
    vi.advanceTimersByTime(250);
    expect(seen).toEqual(['a', 'b']);
    // 'b' взводится ОТ dueAt 250 (дедлайн 350), а не от «сейчас 290» → 60ms, не 100
    expect(clk.delays).toEqual([250, 60]);
    expect(e.state).toBe('playing');
    vi.advanceTimersByTime(60); // точно к дедлайну 350 → 'b' закончился, граница
    expect(e.state).toBe('awaitSection');
    e.destroy();
  });

  it('без опоздания (now == dueAt): обычный полный интервал, склейка его не укорачивает', () => {
    vi.useFakeTimers();
    const clk = spyClock();
    const e = new RsvpEngine(program(), { wpm: 600, autoTiming: false });
    e.play(); // 'a': dueAt 250
    clk.virt = 250; // callback ровно в срок
    vi.advanceTimersByTime(250); // 'b' scheduled from dueAt → dueAt 350, delay 100
    expect(clk.delays).toEqual([250, 100]);
    e.destroy();
  });

  it.each([349, 60_000])('при позднем callback в %i мс слово видно полный интервал', (now) => {
    vi.useFakeTimers();
    const clk = spyClock();
    const e = new RsvpEngine(program(), { wpm: 600, autoTiming: false });
    const seen = words(e);
    e.play(); // 'a': dueAt 250
    clk.virt = now;
    vi.advanceTimersByTime(250);
    expect(seen).toEqual(['a', 'b']);
    vi.advanceTimersByTime(99);
    expect(e.state).toBe('playing');
    vi.advanceTimersByTime(1);
    expect(e.state).toBe('awaitSection');
    e.destroy();
  });

  it('пауза→resume перенорит цепочку от now: старые dueAt не дают delay 0', () => {
    vi.useFakeTimers();
    const clk = spyClock();
    const e = new RsvpEngine(program(), { wpm: 600, autoTiming: false });
    e.play(); // 'a': dueAt 250
    clk.virt = 250;
    vi.advanceTimersByTime(250); // 'b': dueAt 350, delay 100
    e.pause(); // долгая пауза: реального времени прошло много
    clk.virt = 5000;
    e.toggle(); // resume: тот же 'b' с capture-бустом 250ms, НО от now, а не от dueAt 350
    expect(clk.delays).toEqual([250, 100, 250]); // без перенора было бы 0
    clk.virt = 5250;
    vi.advanceTimersByTime(250);
    expect(e.state).toBe('awaitSection'); // 'c' не начался: граница сразу за 'b'
    e.destroy();
  });

  it('граница секции: chained не протекает в следующую секцию — первый timer от now', () => {
    vi.useFakeTimers();
    const clk = spyClock();
    const e = new RsvpEngine(program(), { wpm: 600, autoTiming: false });
    e.play(); // 'a': dueAt 250
    clk.virt = 290;
    vi.advanceTimersByTime(250);
    expect(clk.delays).toEqual([250, 60]);
    clk.virt = 350;
    vi.advanceTimersByTime(60);
    expect(e.state).toBe('awaitSection');
    clk.virt = 450;
    e.toggle(); // вход в 'c' с бустом: от now → 250ms
    expect(clk.delays).toEqual([250, 60, 250]); // без сброса chained осталось бы 150 мс
    e.destroy();
  });

  it('static-карточка (staticHalt): chained не протекает — toggle входит в следующее слово от now', () => {
    vi.useFakeTimers();
    const clk = spyClock();
    const p = program();
    p.sections[0].blocks.push({ kind: 'static', html: '<table/>' });
    p.sections[1].break = false; // иначе следующим шагом встанет граница, а не слово
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false, staticHalt: true });
    e.play(); // 'a': dueAt 250
    clk.virt = 290;
    vi.advanceTimersByTime(250);
    expect(clk.delays).toEqual([250, 60]);
    clk.virt = 350;
    vi.advanceTimersByTime(60);
    expect(e.state).toBe('awaitStatic');
    clk.virt = 450;
    e.toggle(); // 'c' с бустом: от now → 250ms
    expect(clk.delays).toEqual([250, 60, 250]);
    e.destroy();
  });
});

// ============ Ревью плана 3.5: находки №1 (e2e-движок) и №3 (ghost × halt) ============
describe('RsvpEngine: ghost и staticHalt (находка №3)', () => {
  it('ветка false (дефолт): stepBack через пропущенный static → ghost эмитится (pin против регрессии)', () => {
    vi.useFakeTimers();
    const p = program();
    p.sections[0].blocks.splice(1, 0, { kind: 'static', html: '<table/>' }); // words(a,b), static
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false });
    const ghosts: unknown[] = [];
    e.on((ev) => { if (ev.type === 'ghost') ghosts.push(ev.view); });
    e.seek(1, 0, 0); // 'c' — вперёд static не проходил, но ghost считается по геометрии пути
    e.stepBack(); // назад через static(0,1)
    expect(ghosts).toEqual([{ sectionIdx: 0, blockIdx: 1, wordIdx: -1 }]);
    e.destroy();
  });

  it('ветка true (staticHalt): stepBack через static — ghost НЕ эмитится («пропущено» было бы ложью)', () => {
    vi.useFakeTimers();
    const p = program();
    p.sections[0].blocks.splice(1, 0, { kind: 'static', html: '<table/>' });
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false, staticHalt: true });
    const ghosts: unknown[] = [];
    const seen = words(e);
    e.on((ev) => { if (ev.type === 'ghost') ghosts.push(ev); });
    e.play(); // 'a'
    e.pause();
    e.seek(1, 0, 0); // 'c'
    e.stepBack(); // → 'b' через static: в halt-режиме static показывался карточкой, не «пропускался»
    expect(ghosts).toEqual([]);
    expect(seen.slice(-1)).toEqual(['b']); // шаг назад при этом работает как раньше
    e.destroy();
  });
});

// Находка №1 (BLOCKER), движковая половина: program с символьными абзацами должна
// проигрываться через play() без throw (половина buildProgram — в buildProgram.test.ts).
describe('RsvpEngine: program из buildReadingProgram с символьными абзацами', () => {
  it('play() не падает, читаемые слова доходят', () => {
    vi.useFakeTimers();
    const p = buildReadingProgram('—\n\nтекст для движка\n\n… … …\n');
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false });
    const seen = words(e);
    expect(() => e.play()).not.toThrow();
    vi.advanceTimersByTime(2000);
    expect(e.state).toBe('done');
    expect(seen).toEqual(['текст', 'для', 'движка']);
    e.destroy();
  });
});

// §11 п. 1 (приёмка 2026-11-12): движок эмитит orp по правилу из opts (дефолт
// 'third'), смена правила — setOrpRule на лету без пересборки движка; текущий
// кадр не переэмитится (UI пересчитывает сам — см. эффект orpRule в useReader).
describe('RsvpEngine: orp в событии word — по правилу opts/setOrpRule', () => {
  const wordsWithOrp = (e: RsvpEngine) => {
    const seen: { text: string; orp: number }[] = [];
    e.on((ev) => { if (ev.type === 'word') seen.push({ text: ev.word.text, orp: ev.orp }); });
    return seen;
  };
  const progWord = (text: string): ReadingProgram => ({
    sections: [{ heading: null, level: 0, break: false, blocks: [{ kind: 'words', words: mk([text]) }] }],
    references: [], meta: { title: 't', wordCount: 1 },
  });

  it('дефолт (opts без orpRule) === "third": «загадок» (7 букв, 6–9→2) даёт орп=2', () => {
    vi.useFakeTimers();
    const e = new RsvpEngine(progWord('загадок'), { wpm: 600, autoTiming: false });
    const seen = wordsWithOrp(e);
    e.play();
    expect(seen).toEqual([{ text: 'загадок', orp: 2 }]);
    e.destroy();
  });

  it('opts.orpRule="third" — историческая таблица core-v0.1: 7 букв → 2', () => {
    vi.useFakeTimers();
    const e = new RsvpEngine(progWord('загадок'), { wpm: 600, autoTiming: false, orpRule: 'third' });
    const seen = wordsWithOrp(e);
    e.play();
    expect(seen).toEqual([{ text: 'загадок', orp: 2 }]);
    e.destroy();
  });

  it('opts.orpRule="center" — середина: «загадок» → k=floor(6/2)=3', () => {
    vi.useFakeTimers();
    const e = new RsvpEngine(progWord('загадок'), { wpm: 600, autoTiming: false, orpRule: 'center' });
    const seen = wordsWithOrp(e);
    e.play();
    expect(seen).toEqual([{ text: 'загадок', orp: 3 }]);
    e.destroy();
  });

  it('setOrpRule на лету: следующее событие word уже по новому правилу, без пересборки', () => {
    vi.useFakeTimers();
    const p: ReadingProgram = {
      sections: [{ heading: null, level: 0, break: false, blocks: [{ kind: 'words', words: mk(['abcdefg', 'abcdefg']) }] }],
      references: [], meta: { title: 't', wordCount: 2 },
    };
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: false }); // 'third'
    const seen = wordsWithOrp(e);
    e.play();
    expect(seen[0]).toEqual({ text: 'abcdefg', orp: 2 }); // capture-буст, third
    e.setOrpRule('center');
    vi.advanceTimersByTime(250); // «съесть» буст → второе слово
    expect(seen[1]).toEqual({ text: 'abcdefg', orp: 3 }); // новое правило без пересборки
    e.destroy();
  });

  it('setOrpRule — только поле, ms/позиция не трогаются (движок не destroy-ится)', () => {
    vi.useFakeTimers();
    const e = new RsvpEngine(progWord('загадок'), { wpm: 600, autoTiming: false });
    e.play();
    const state = e.state;
    e.setOrpRule('center');
    expect(e.state).toBe(state);
    expect(e.wpm).toBe(600);
    e.destroy();
  });
});

// приёмка 2026-11-13 (владелец): pauseScale — масштаб СИЛЫ пауз, а не общей
// длительности: msFor = base × (1 + (pauseAfter − 1) × pauseScale). Голые слова
// (pauseAfter = 1) не тронуты ни при каком pauseScale. Дефолт 1 — прежняя
// формула base × pauseAfter (мусорный вход → 1). Capture-буст — тоже пауза,
// его пол ×2.5 масштабуется так же: base × (1 + (2.5 − 1) × pauseScale).
describe('RsvpEngine: pauseScale — множитель пауз (приёмка 2026-11-13)', () => {
  const w = (pauseAfter: number): Word => ({ text: 'x', pauseAfter });

  it('msFor: pauseAfter=1 не тронут при любом pauseScale; паузы масштабируются относительно базы', () => {
    const e0 = new RsvpEngine(program(), { wpm: 600, autoTiming: true }); // дефолт pauseScale=1
    expect(e0.msFor(w(1))).toBe(100);
    expect(e0.msFor(w(2))).toBe(200);
    expect(e0.msFor(w(1.5))).toBe(150);

    const eHalf = new RsvpEngine(program(), { wpm: 600, autoTiming: true, pauseScale: 0.5 });
    expect(eHalf.msFor(w(1))).toBe(100); // база × (1 + 0×0.5)
    expect(eHalf.msFor(w(2))).toBe(150); // база × (1 + 1×0.5)
    expect(eHalf.msFor(w(1.5))).toBe(125); // база × (1 + 0.5×0.5)

    const eMax = new RsvpEngine(program(), { wpm: 600, autoTiming: true, pauseScale: 2 });
    expect(eMax.msFor(w(1))).toBe(100);
    expect(eMax.msFor(w(2))).toBe(300); // база × (1 + 1×2)

    const eOff = new RsvpEngine(program(), { wpm: 600, autoTiming: false, pauseScale: 2 });
    expect(eOff.msFor(w(3))).toBe(100); // autoTiming off — множитель не участвует
  });

  it('setPauseScale live: следующие слова уже по новой силе пауз, без пересборки', () => {
    vi.useFakeTimers();
    const p: ReadingProgram = {
      sections: [
        {
          heading: null,
          level: 0,
          break: false,
          blocks: [
            {
              kind: 'words',
              words: [
                { text: 'a', pauseAfter: 1 },
                { text: 'b', pauseAfter: 2 },
                { text: 'c', pauseAfter: 2 },
              ],
            },
          ],
        },
      ],
      references: [],
      meta: { title: 't', wordCount: 3 },
    };
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: true });
    const seen: { t: string; ms: number }[] = [];
    e.on((ev) => { if (ev.type === 'word') seen.push({ t: ev.word.text, ms: ev.ms }); });
    e.play(); // 'a' — capture-буст
    expect(seen[0]).toEqual({ t: 'a', ms: 250 }); // ×1 → прежние 250
    e.setPauseScale(0.5);
    expect(e.pauseScale).toBe(0.5);
    vi.advanceTimersByTime(250);
    expect(seen[1]).toEqual({ t: 'b', ms: 150 }); // база 100 × (1 + 1×0.5)
    e.destroy();
  });

  it('capture-буст масштабуется как пауза: ×2.5 → base × (1 + 1.5 × pauseScale)', () => {
    vi.useFakeTimers();
    const e = new RsvpEngine(program(), { wpm: 600, autoTiming: false, pauseScale: 2 });
    const seen = words(e);
    const ms: number[] = [];
    e.on((ev) => { if (ev.type === 'word') ms.push(ev.ms); });
    e.play();
    expect(seen).toEqual(['a']);
    expect(ms[0]).toBe(400); // база 100 × (1 + 1.5×2)
    vi.advanceTimersByTime(400);
    expect(ms[1]).toBe(100); // голые слова (pauseAfter=1) не тронуты
    e.destroy();
  });

  it('pauseScale = 1 (дефолт) — прежние тайминги: авто-множитель и буст ×2.5 без регресса', () => {
    vi.useFakeTimers();
    const p = program();
    const blk = p.sections[0].blocks[0];
    if (blk.kind === 'words') blk.words[0].pauseAfter = 4;
    const e = new RsvpEngine(p, { wpm: 600, autoTiming: true });
    expect(e.pauseScale).toBe(1);
    const ms: number[] = [];
    e.on((ev) => { if (ev.type === 'word') ms.push(ev.ms); });
    e.play();
    expect(ms).toEqual([400]); // max(400, 250) — как до правки
    vi.advanceTimersByTime(400);
    expect(ms).toEqual([400, 100]);
    e.destroy();
  });

  it('не-конечный pauseScale в opts → 1 (безумный вход не ломает тайминги)', () => {
    const e = new RsvpEngine(program(), { wpm: 600, autoTiming: true, pauseScale: Number.NaN });
    expect(e.pauseScale).toBe(1);
    expect(e.msFor({ text: 'x', pauseAfter: 2 })).toBe(200);
    e.destroy();
  });
});

