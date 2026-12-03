import type { ReadingProgram, Word } from './types';
import { orpIndex, type OrpRule } from './orp';

export type EngineState = 'idle' | 'playing' | 'paused' | 'awaitSection' | 'awaitStatic' | 'done';

export interface WordView { sectionIdx: number; blockIdx: number; wordIdx: number }

export type EngineEvent =
  | { type: 'word'; word: Word; view: WordView; orp: number; ms: number }
  | { type: 'static'; view: WordView }
  | { type: 'sectionStart'; sectionIdx: number; heading: string | null }
  | { type: 'state'; state: EngineState }
  | /** план 3.5 T2 (решение №5): static-блок проглочен насквозь (staticHalt=false) —
     * не позиция прогресса, событие для UI-таба «Контент» */
    { type: 'staticPass'; view: WordView; label?: 'table' | 'code' }
  | /** решение №7: шаг назад через пропущенный static — «призрачный» кадр для UI
     * (событие, НЕ позиция прогресса; → уходит вперёд, ← продолжает назад) */
    { type: 'ghost'; view: WordView }
  | { type: 'finished' };

export interface EngineOptions {
  wpm: number;
  autoTiming: boolean;
  /** рубильник «останавливаться на статике» (решение №5/№10); дефолт false — passthrough */
  staticHalt?: boolean;
  /** §11 п. 1 (приёмка 2026-11-12): правило точки фиксации; дефолт 'third' (Spritz 1/3) */
  orpRule?: OrpRule;
  /**
   * приёмка 2026-11-13: масштаб СИЛЫ пауз, дефолт 1. ms = base × (1 + (pauseAfter − 1) ×
   * pauseScale): голые слова (×1) не тронуты, паузная надбавка укорачивается/растёт.
   */
  pauseScale?: number;
}

const WPM_MIN = 50, WPM_MAX = 1200;
/**
 * §10 capture-буст: первое слово после старта/границы/паузы держится на экране
 * не меньше ×2.5 от БАЗЫ (60000/wpm), а не от ms слова с авто-множителями —
 * иначе pauseAfter=2.5 (конец предложения) превратился бы в 6.25× и чтение
 * спотыкался. «≥×2.5» из спеки = нижняя граница, поэтому max().
 * приёмка 2026-11-13: буст — тоже пауза, его надбавка масштабуется pauseScale
 * так же, как у слов: база × (1 + (CAPTURE_BOOST − 1) × pauseScale).
 */
const CAPTURE_BOOST = 2.5;
/**
 * N1: не-конечные входы (NaN из JSON.parse(localStorage) и т.п.) НЕ должны проходить
 * дальше: setTimeout(NaN) = 0 мс и чтение несётся без задержек. NaN → WPM_MIN,
 * ±Infinity → ближайшая граница диапазона.
 */
export const clampWpm = (n: number): number => {
  if (!Number.isFinite(n)) return Number.isNaN(n) ? WPM_MIN : n > 0 ? WPM_MAX : WPM_MIN;
  return Math.min(WPM_MAX, Math.max(WPM_MIN, Math.round(n / 25) * 25));
};

type Step =
  | { kind: 'word'; view: WordView }
  | { kind: 'static'; view: WordView }
  | { kind: 'boundary'; sectionIdx: number }
  | { kind: 'end' };

/** шаг, который что-то показывает (слово или static-карточка) */
type ShowStep = Extract<Step, { kind: 'word' | 'static' }>;

export class RsvpEngine {
  private pos: WordView = { sectionIdx: 0, blockIdx: 0, wordIdx: 0 };
  private _state: EngineState = 'idle';
  private pendingBoundary: number | null = null;
  /** §10: ближайшее показанное слово получает capture-буст (снимается при показе) */
  private boost = false;
  /** ms, с которым реально показана текущая позиция (= значение в событии word и в таймере) */
  private lastMs = 0;
  /**
   * §4: абсолютный дедлайн текущего слова в домене performance.now(). Цепочка
   * setTimeout склеивается по нему, поэтому переполнение планировщика (1–16 мс
   * на Windows) вычитается из следующего delay и не накапливается в дрейф.
   */
  private dueAt = 0;
  /** §4: следующая schedule() продолжает цепочку от dueAt (ставится только из callback таймера) */
  private chained = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Set<(e: EngineEvent) => void>();
  wpm: number;
  autoTiming: boolean;
  /** false (дефолт): static проходится насквозь; true: прежнее awaitStatic */
  readonly staticHalt: boolean;
  /** §11 п. 1 (приёмка 2026-11-12): правило ORP для события word (см. setOrpRule) */
  orpRule: OrpRule;
  /**
   * приёмка 2026-11-13: масштаб силы пауз (см. EngineOptions.pauseScale).
   * LIVE-поле, как autoTiming: setPauseScale меняет тайминги следующих слов
   * без пересборки движка; не-конечный вход → 1.
   */
  pauseScale: number;

  constructor(private program: ReadingProgram, opts: EngineOptions) {
    this.wpm = clampWpm(opts.wpm);
    this.autoTiming = opts.autoTiming;
    this.staticHalt = opts.staticHalt ?? false;
    this.orpRule = opts.orpRule ?? 'third';
    this.pauseScale = Number.isFinite(opts.pauseScale ?? NaN) ? (opts.pauseScale as number) : 1;
  }

  get state(): EngineState { return this._state; }
  private set state(s: EngineState) {
    if (s === this._state) return;
    this._state = s;
    this.emit({ type: 'state', state: s });
  }

  on(cb: (e: EngineEvent) => void): () => void {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }
  private emit(e: EngineEvent) { for (const cb of this.listeners) cb(e); }

  /**
   * ms показа слова. приёмка 2026-11-13: pauseAfter трактуется как СИЛА паузы
   * относительно базы: ms = base × (1 + (pauseAfter − 1) × pauseScale). При
   * pauseScale = 1 это прежняя формула base × pauseAfter (голые слова ×1 —
   * база, не зависят от scale ни при каком scale).
   */
  msFor(word: Word): number {
    const base = 60000 / this.wpm;
    const pause = this.autoTiming ? word.pauseAfter : 1;
    return Math.round(base * (1 + (pause - 1) * this.pauseScale));
  }

  /** первый show-объект секции i (word|static); null — если в секции показывать нечего */
  private sectionEntry(i: number): ShowStep | null {
    const s = this.program.sections[i];
    if (!s) return null;
    for (let b = 0; b < s.blocks.length; b++) {
      const blk = s.blocks[b];
      if (blk.kind === 'static') return { kind: 'static', view: { sectionIdx: i, blockIdx: b, wordIdx: -1 } };
      if (blk.words.length) return { kind: 'word', view: { sectionIdx: i, blockIdx: b, wordIdx: 0 } };
    }
    return null;
  }

  /**
   * Первая показуемая позиция, начиная с секции from: пустые секции (в т.ч. break)
   * проходятся насквозь — иначе граница пустышки софт-локает движок (review C1).
   */
  private firstShowable(from: number): ShowStep | { kind: 'end' } {
    for (let i = from; i < this.program.sections.length; i++) {
      const entry = this.sectionEntry(i);
      if (entry) return entry;
    }
    return { kind: 'end' };
  }

  private nextStep(from: WordView): Step {
    for (let i = from.sectionIdx; i < this.program.sections.length; i++) {
      if (i === from.sectionIdx) {
        const s = this.program.sections[i];
        const blk = s.blocks[from.blockIdx];
        if (blk.kind === 'words' && from.wordIdx + 1 < blk.words.length)
          return { kind: 'word', view: { ...from, wordIdx: from.wordIdx + 1 } };
        for (let b = from.blockIdx + 1; b < s.blocks.length; b++) {
          const nb = s.blocks[b];
          if (nb.kind === 'static')
            return { kind: 'static', view: { sectionIdx: i, blockIdx: b, wordIdx: -1 } };
          if (nb.words.length)
            return { kind: 'word', view: { sectionIdx: i, blockIdx: b, wordIdx: 0 } };
        }
      } else {
        const s = this.program.sections[i];
        const entry = this.sectionEntry(i);
        if (!entry) continue; // пустая секция — не остановка
        if (s.break) return { kind: 'boundary', sectionIdx: i };
        return entry;
      }
    }
    return { kind: 'end' };
  }

  /**
   * Шаг вперёд без остановок на карточках разделов: следующее слово или static
   * (спека §10: ←/→ проходят карточки). Пустые секции также пропускаются.
   */
  private scanForward(from: WordView): Step {
    const blk = this.program.sections[from.sectionIdx]?.blocks[from.blockIdx];
    if (blk && blk.kind === 'words' && from.wordIdx + 1 < blk.words.length)
      return { kind: 'word', view: { ...from, wordIdx: from.wordIdx + 1 } };
    for (let i = from.sectionIdx; i < this.program.sections.length; i++) {
      const s = this.program.sections[i];
      for (let b = i === from.sectionIdx ? from.blockIdx + 1 : 0; b < s.blocks.length; b++) {
        const nb = s.blocks[b];
        if (nb.kind === 'static') return { kind: 'static', view: { sectionIdx: i, blockIdx: b, wordIdx: -1 } };
        if (nb.words.length) return { kind: 'word', view: { sectionIdx: i, blockIdx: b, wordIdx: 0 } };
      }
    }
    return { kind: 'end' };
  }

  /** Шаг назад без остановок на карточках: предыдущее слово (static при ходе назад пропускается). */
  private scanBackward(from: WordView): WordView | null {
    for (let i = from.sectionIdx; i >= 0; i--) {
      const s = this.program.sections[i];
      if (!s) continue;
      for (let b = i === from.sectionIdx ? from.blockIdx : s.blocks.length - 1; b >= 0; b--) {
        const blk = s.blocks[b];
        if (blk.kind !== 'words' || !blk.words.length) continue;
        const wIdx = i === from.sectionIdx && b === from.blockIdx ? from.wordIdx - 1 : blk.words.length - 1;
        if (wIdx >= 0) return { sectionIdx: i, blockIdx: b, wordIdx: wIdx };
      }
    }
    return null;
  }

  private wordAt(v: WordView): Word {
    const blk = this.program.sections[v.sectionIdx].blocks[v.blockIdx];
    if (blk.kind !== 'words') throw new Error('not a word view');
    return blk.words[v.wordIdx];
  }

  private clear() { if (this.timer) { clearTimeout(this.timer); this.timer = null; } }

  /** label статической карточки для UI (решение №5): <table…> → table, остальное → code */
  private staticLabel(v: WordView): 'table' | 'code' {
    const blk = this.program.sections[v.sectionIdx]?.blocks[v.blockIdx];
    const html = blk && blk.kind === 'static' ? blk.html : '';
    return /^\s*<table/i.test(html) ? 'table' : 'code';
  }

  /**
   * Ближайший к `to` static-блок строго между позициями from < to (в порядке
   * документа) — для ghost-события при ходе назад (решение №7).
   */
  private staticBetween(from: WordView, to: WordView): WordView | null {
    for (let i = to.sectionIdx; i >= from.sectionIdx; i--) {
      const s = this.program.sections[i];
      if (!s) continue;
      const loB = i === from.sectionIdx ? from.blockIdx : -1;
      const hiB = i === to.sectionIdx ? to.blockIdx : s.blocks.length;
      for (let b = hiB - 1; b > loB; b--) {
        if (s.blocks[b]?.kind === 'static') return { sectionIdx: i, blockIdx: b, wordIdx: -1 };
      }
    }
    return null;
  }

  /**
   * Показать текущую позицию. ms берётся из lastMs — того же значения, по которому
   * взведён таймер (см. schedule()), чтобы UI и планировщик не разошлись.
   */
  private showCurrent() {
    const w = this.wordAt(this.pos);
    this.emit({
      type: 'word',
      word: w,
      view: { ...this.pos },
      orp: orpIndex(w.text, this.orpRule),
      ms: this.lastMs,
    });
  }

  /**
   * §10 capture-буст: ms для ближайшего показа. Сам msFor() НЕ трогаем — его зовёт
   * UI для превью; «съесть» буст внутри msFor() значит потерять его при первом
   * вызове извне (двойной вызов = двойное списание флага).
   * приёмка 2026-11-13: буст — тоже пауза, его надбавка (×2.5 − 1) масштабуется
   * pauseScale наравне с pauseAfter.
   */
  private boostedMs(w: Word): number {
    const ms = this.msFor(w);
    if (!this.boost) return ms;
    this.boost = false;
    const base = 60000 / this.wpm;
    return Math.max(ms, Math.round(base * (1 + (CAPTURE_BOOST - 1) * this.pauseScale)));
  }

  /**
   * Таймер взводится ДО показа слова: если слушатель синхронно вызовет
   * pause()/destroy() на событии word, уже взведённый таймер будет снят,
   * а не перезаряжен после emit (review I2).
   * Возвращает ms, ушедший в setTimeout, — showCurrent() обязан эмитить то же.
   * §4: из таймерного callback (chained) следующий delay = dueAt + ms − now,
   * т.е. опоздание вычитается из следующего интервала (склейка по perf.now),
   * а не суммируется в дрейф. Вход в игру/пауза/seek/setWpm (chained=false)
   * перенорит цепочку от «сейчас».
   */
  private schedule(): number {
    this.clear();
    const ms = this.boostedMs(this.wordAt(this.pos));
    const now = performance.now();
    // Если компенсация съест больше половины показа, начинаем новый интервал.
    const from = this.chained && now - this.dueAt <= ms / 2 ? this.dueAt : now;
    this.chained = false;
    this.dueAt = from + ms;
    this.timer = setTimeout(() => {
      if (this._state === 'playing') { this.chained = true; this.advance(); }
    }, Math.max(0, this.dueAt - now));
    return ms;
  }

  /**
   * Показать позицию на паузе (без таймера): seek/restartSection/stepBack/шаг вперёд.
   * Capture-буст сюда не заглядывает: §10 бустит только продолжение чтения,
   * а перепоказы SPA (←/→, seek) остаются «как есть».
   */
  private showPaused(): void {
    this.clear();
    this.state = 'paused';
    this.lastMs = this.msFor(this.wordAt(this.pos));
    this.showCurrent();
  }

  /** показать текущую позицию и запланировать переход к следующей (если продолжаем играть) */
  private advance(): void {
    this.clear();
    this.goToStep(this.nextStep(this.pos), true);
  }

  private showStatic(view: WordView): void {
    this.pos = { ...view, wordIdx: -1 };
    this.chained = false;
    this.state = 'awaitStatic';
    this.emit({ type: 'static', view: { ...this.pos } });
  }

  /** sectionStart при входе в другую секцию (вызывать ДО изменения pos) */
  private enterSection(i: number): void {
    if (i === this.pos.sectionIdx) return;
    const s = this.program.sections[i];
    this.emit({ type: 'sectionStart', sectionIdx: i, heading: s.heading });
  }

  private goToStep(step: Step, resumePlay: boolean) {
    if (step.kind === 'word' || step.kind === 'static') this.enterSection(step.view.sectionIdx);
    switch (step.kind) {
      case 'word': {
        this.pos = step.view;
        if (resumePlay) { this.state = 'playing'; this.lastMs = this.schedule(); this.showCurrent(); }
        else this.showPaused();
        break;
      }
      case 'static': {
        if (this.staticHalt) {
          this.showStatic(step.view);
          break;
        }
        // план 3.5 T2 (решение №5): static — НЕ позиция остановки. Событие
        // staticPass для UI + немедленное продолжение. Рекурсия безопасна:
        // nextStep() от переданного view движется строго вперёд по документу
        // (blockIdx/sectionIdx возрастают), цепь заканчивается word|boundary|end;
        // «пустой документ» даёт end → finish() — зацикливание исключено.
        this.pos = step.view;
        this.emit({ type: 'staticPass', view: step.view, label: this.staticLabel(step.view) });
        this.goToStep(this.nextStep(step.view), resumePlay);
        break;
      }
      case 'boundary':
        this.pendingBoundary = step.sectionIdx;
        this.state = 'awaitSection';
        this.chained = false; // §4: то же на границе секции и на финише
        break;
      case 'end':
        this.chained = false;
        this.finish();
        break;
    }
  }

  play(): void {
    if (this._state === 'done' || this._state === 'playing') return;
    // await*: показывать нечего (static/граница) — продолжаем через toggle,
    // иначе showCurrent() на static-view бросает 'not a word view'
    if (this._state === 'awaitSection' || this._state === 'awaitStatic') return this.toggle();
    if (this._state === 'idle') {
      this.boost = true; // §10: первое слово после старта — с бустом
      const entry = this.firstShowable(0);
      if (entry.kind === 'end') return this.finish();
      // goToStep не считает «входом» секцию, в которой pos уже стоит (sectionIdx 0) —
      // для неё sectionStart эмитим явно
      const idx = entry.view.sectionIdx;
      if (idx === 0) this.emit({ type: 'sectionStart', sectionIdx: 0, heading: this.program.sections[0].heading });
      this.goToStep(entry, true); // word|static (пустые секции уже пройдены насквозь)
      return;
    }
    this.boost = true; // §10: resume из паузы — то же слово перепоказываем дольше
    this.state = 'playing';
    this.lastMs = this.schedule();
    this.showCurrent();
  }

  pause(): void { if (this._state === 'playing') { this.clear(); this.state = 'paused'; } }

  toggle(): void {
    if (this._state === 'playing') return this.pause();
    if (this._state === 'paused') return this.play();
    if (this._state === 'awaitSection' && this.pendingBoundary !== null) {
      const i = this.pendingBoundary; this.pendingBoundary = null;
      this.boost = true; // §10: вход в новую секцию после границы
      const entry = this.sectionEntry(i);
      if (entry) { this.goToStep(entry, true); return; }
      return this.goToStep(this.firstShowable(i + 1), true); // секция опустела — ищем дальше
    }
    if (this._state === 'awaitStatic') {
      this.boost = true; // §10: продолжение после static-карточки
      return this.goToStep(this.nextStep(this.pos), true);
    }
    if (this._state === 'idle') return this.play();
  }

  /**
   * Шаг на слово, оставаясь на паузе; карточки разделов проходятся насквозь (review I3).
   * polish task 5: из idle позиция {0,0,0} НЕ «показана» — scanForward от неё съедал
   * первое слово. Вход в чтение — через firstShowable(0), та же точка входа, что у play().
   * final review 4: вход из idle эмитит sectionStart симметрично play() — иначе
   * UI-зеркало (useReader) при шаге из idle не получало события входа в секцию 0.
   * goToStep не считает «входом» секцию, где pos уже стоит (sectionIdx 0), поэтому
   * для entry в секции 0 (в т.ч. с break) эмитим явно ровно один раз; для idx > 0
   * (пустые стартовые секции пройдены) sectionStart даёт enterSection — дважды не будет.
   */
  stepForward(): void {
    if (this._state === 'done') return;
    this.pendingBoundary = null; // шаг проходит текущую границу, но может встретить следующую
    if (this._state === 'idle') {
      const entry = this.firstShowable(0);
      if (entry.kind !== 'end' && entry.view.sectionIdx === 0) {
        this.emit({ type: 'sectionStart', sectionIdx: 0, heading: this.program.sections[0].heading });
      }
      this.goToStep(entry, false);
      return;
    }
    this.goToStep(this.scanForward(this.pos), false);
  }

  /**
   * Шаг на слово назад, проходя границы секций и пустые секции; за первым словом — no-op.
   * план 3.5 T2 (решение №7): если назад перешагиваем через пропущенный static —
   * эмитим ghost-событие с его view (только для UI-«призрачного» кадра, позиция
   * прогресса на static не встаёт).
   */
  stepBack(): void {
    if (this._state === 'done') return;
    const prev = this.scanBackward(this.pos);
    if (!prev) return;
    // Находка ревью 3.5 №3 (MINOR): в halt-режиме static НЕ пропускался — он
    // показывался карточкой (awaitStatic), и ghost «пропущено при чтении» врал.
    const ghost = this.staticBetween(prev, this.pos);
    if (ghost && !this.staticHalt) this.emit({ type: 'ghost', view: ghost });
    this.enterSection(prev.sectionIdx);
    this.pos = prev;
    this.showPaused();
  }

  seek(sectionIdx: number, blockIdx = 0, wordIdx = 0): void {
    const s = this.program.sections[sectionIdx];
    const blk = s ? s.blocks[blockIdx] : undefined;
    if (!s || !blk || (blk.kind === 'words' && !blk.words[wordIdx])) return; // нет такой позиции — no-op
    this.clear();
    this.pendingBoundary = null;
    this.boost = false; // seek/restartSection — перепоказы SPA, буста не дают (§10)
    if (blk.kind === 'static') return this.showStatic({ sectionIdx, blockIdx, wordIdx });
    this.pos = { sectionIdx, blockIdx, wordIdx };
    this.emit({ type: 'sectionStart', sectionIdx, heading: s.heading });
    if (this._state === 'playing') { this.lastMs = this.schedule(); this.showCurrent(); }
    else this.showPaused();
  }

  restartSection(): void {
    const s = this.program.sections[this.pos.sectionIdx];
    if (!s) return;
    const firstWords = s.blocks.findIndex((b) => b.kind === 'words');
    if (firstWords < 0) return;
    this.seek(this.pos.sectionIdx, firstWords, 0);
  }

  setWpm(n: number): void { this.wpm = clampWpm(n); }

  /**
   * §11 п. 1 (приёмка 2026-11-12): смена правила точки фиксации НА ЛЕТУ, без
   * пересборки движка (позиция и таймер не трогаются). Следующее событие word
   * эмитится уже по новому правилу; ТЕКУЩИЙ кадр движок не переэмитит — UI
   * (useReader) пересчитывает orp текущего snapshot сам, см. эффект orpRule.
   */
  setOrpRule(rule: OrpRule): void { this.orpRule = rule; }

  /**
   * приёмка 2026-11-13: масштаб силы пауз НА ЛЕТУ, без пересборки движка
   * (позиция и текущий таймер не трогаются — следующие слова уже по новой силе).
   * Не-конечный вход → 1 (дефолт), как в конструкторе.
   */
  setPauseScale(scale: number): void {
    this.pauseScale = Number.isFinite(scale) ? scale : 1;
  }

  private finish(): void { this.clear(); this.state = 'done'; this.emit({ type: 'finished' }); }

  destroy(): void { this.clear(); this.listeners.clear(); }
}
