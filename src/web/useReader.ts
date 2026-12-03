import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RsvpEngine, type EngineEvent, type EngineState, type WordView } from '../core/engine.ts';
import { orpIndex } from '../core/orp.ts';
import type { ReadingProgram } from '../core/types.ts';
import { prefersReducedMotion } from './reduced-motion.ts';
import type { Settings } from './store.ts';

/**
 * useReader — binding RsvpEngine к React-state (task 8).
 *
 * Разделение ответственности (решение по brief):
 *  - движок владеет ВСЕМИ таймингами показа, capture-бустом (§10 ≥×2.5) и
 *    обходом программы; UI буст НЕ дублирует — snapshot.word.ms это ms события;
 *  - countdown границы раздела (3 с, §10 «обратимый таймер») — состояние ХУКА:
 *    у движка для него нет таймера. awaitingSection(countdown:false) — карточка
 *    без автосъёма (reduced motion или «контроль уже нажимали»);
 *  - awaitStatic (таблица/код/«Источники») — только ручное продолжение, таймера
 *    здесь нет никогда;
 *  - keyboard/клики — в Reader (task 11), здесь только controls-обёртки 1:1.
 *
 * CONTRACT (решение контроллера review-r1): program — ССЫЛАЕМО СТАБИЛЬНЫЙ
 * объект: хук не глубоком-сравнивает программы, смена идентичности program
 * пересоздаёт движок, и новый движок стартует с координат третьего аргумента
 * initialView — то есть позицию при пересборке сохраняет ВЛАДЕЛЕЦ, переслав в
 * initialView последнее показанное слово (так делает Reader.seedView, review
 * task-1112 I-3; само по себе пересоздание позицию теряет). Caller (task 11)
 * обязан мемоизировать (useState/useMemo). Настройки live: wpm —
 * engine.setWpm, autoTiming — public-поле движка (явного сеттера в core нет, и
 * добавлять нечем), orpRule — engine.setOrpRule + пересчёт текущего кадра
 * (§11 п. 1, приёмка 2026-11-12; движок переизлучает кадр сам НЕ будет).
 *
 * События word и static несут позицию показанного слова или карточки.
 */

/** §10: пауза на границе раздела = обратимый таймер 3 с. */
export const COUNTDOWN_MS = 3000;

export interface WordSnapshot {
  text: string;
  /** индекс code point'а центрального глифа (core orpIndex) — Stage мапит в строку */
  orp: number;
  /** ms фактического показа (уже с capture-бустом движка) */
  ms: number;
}

/**
 * План 3.5 T4 (решение №5): запись passage статического блока. Позиция в
 * program (для заголовка секции и html) + label из события движка.
 */
export interface StaticSnapshot {
  sectionIdx: number;
  blockIdx: number;
  label: 'table' | 'code';
}

export interface SectionSnapshot {
  /** 0-based, как в WordView.sectionIdx; «§ N/M» рисует Chrome (task 10) */
  idx: number;
  heading: string | null;
  total: number;
}

export interface Snapshot {
  state: EngineState;
  /** последнее показанное слово (для paused/playing; карточки Stage рисует приоритетом) */
  word?: WordSnapshot;
  section: SectionSnapshot;
  /** горит карточка границы раздела; countdown — взведён ли авто-таймер хука */
  awaitingSection?: { countdown: boolean };
  /** awaitStatic (только в режиме staticHalt / явном seek): SANITIZED html блока
   *  (spec §3 «sanitized HTML-string», C-1): строку производил
   *  core/buildProgram.staticHtml через hast-util-sanitize. */
  awaitingStatic?: string;
  /** план 3.5 T4 (решение №5): static-блоки, пройденные насквозь в этом сеансе
   *  (порядок passage) — источник таба «Контент» */
  statics?: StaticSnapshot[];
  /** план 3.5 T4 (решение №7): временный «призрачный» кадр ← через статику */
  ghost?: StaticSnapshot;
  finished: boolean;
  /** эффективный wpm движка (для бейджа; settings.wpm обновляет Reader через store) */
  wpm: number;
  /** текущая позиция для progress-save (task 11); static — wordIdx:-1 */
  view?: WordView;
}

export interface ReaderControls {
  toggle(): void;
  /**
   * ±шаг скорости (Chrome: nudgeWpm(±25)). ИМЕННО дельта, не абсолютное
   * значение: newWpm = engine.wpm + delta, движок клампит (clampWpm,
   * snap 25, 50..1200). Дефолт скорости читателя живёт в settings.wpm (store),
   * сюда не пишется.
   */
  nudgeWpm(delta: number): void;
  stepFwd(): void;
  stepBack(): void;
  restartSection(): void;
  /**
   * К первой позиции анонсированной/следующей видимой секции — НЕ пропускает
   * содержимое: в awaitSection — ровно один шаг в B (engine.stepForward проходит
   * карточку, review I3), из idle — эквивалент stepFwd (первое слово A, final
   * review 5; движок эмитит sectionStart(0) симметрично play()).
   */
  jumpNextSection(): void;
  /** §10 «␣ раньше»: сбросить countdown и продолжить (вне awaitSection — no-op) */
  skipCountdown(): void;
  /**
   * Приёмка 2026-11-14 B: переход к главе — engine.seek на первую показуемую
   * позицию секции (static-блок или первое слово пустого words-блока; пустая
   * секция / несуществующий индекс — no-op, позиция и состояние не меняются).
   * После перехода сеанс СТОИТ на паузе (paused/awaitStatic) — продолжать
   * читатель сам (Space); во время игры jump сначала паузит.
   */
  jumpToSection(i: number): void;
}

export interface UseReaderResult {
  snap: Snapshot;
  controls: ReaderControls;
}

const hasContent = (program: ReadingProgram, i: number): boolean =>
  program.sections[i].blocks.some((b) => b.kind === 'static' || b.words.length > 0);

/**
 * Глубокое равенство Snapshot — страховка sync() от холостых re-render (и от
 * циклов, когда caller передаёт неcтабильный program: effect-per-identity
 * пересоздаёт движок, setSnap дёргает render…). Поля — только примитивы
 * и мелкие объекты, JSON-сравнение корректно (ключи вставляются в одном
 * порядке, undefined-полей в serde нет).
 */
const snapEqual = (a: Snapshot, b: Snapshot): boolean => JSON.stringify(a) === JSON.stringify(b);

/** первая «контентная» секция с индекса from (включительно) — для имени секции границы */
function firstContentSection(program: ReadingProgram, from: number): number | null {
  for (let i = from; i < program.sections.length; i++) if (hasContent(program, i)) return i;
  return null;
}

/**
 * план 3.5 T4 (resume-кламп): первое СЛОВО строго после (sectionIdx, blockIdx)
 * — в ту же секцию, потом дальше по документу. null — слов после нет.
 */
function nextWordViewAfter(
  program: ReadingProgram,
  sectionIdx: number,
  blockIdxExclusive: number,
): WordView | null {
  for (let i = sectionIdx; i < program.sections.length; i++) {
    const blocks = program.sections[i].blocks;
    for (let b = i === sectionIdx ? blockIdxExclusive + 1 : 0; b < blocks.length; b++) {
      const blk = blocks[b];
      if (blk.kind === 'words' && blk.words.length > 0) {
        return { sectionIdx: i, blockIdx: b, wordIdx: 0 };
      }
    }
  }
  return null;
}

export function useReader(
  program: ReadingProgram,
  settings: Settings,
  initialView?: WordView,
  /**
   * М-C: скорость СЕАНСА (nudge ±, ?wpm=, progress.wpm). Движок пересоздаётся
   * по идентичности program (стабильный-program контракт), и «взять wpm из
   * settings» на пересборке = потерять скорость, которую читатель задал стрелками:
   * boundary, mtime-reload и restart уводили сеанс обратно к sr.settings.wpm.
   * Хук держит своё sessionWpm-состояние: начальное — initialWpm ?? settings.wpm,
   * дальше ± пишет в него, а settings.wpm (панель) перебивает его как ЯВНЫЙ
   * выбор владельца.
   */
  initialWpm?: number,
): UseReaderResult {
  // «latest value» refs: события движка и controls должны видеть свежие
  // program/settings/initialView без пересоздания движка на каждый render.
  const programRef = useRef(program);
  programRef.current = program;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const initialViewRef = useRef(initialView);
  initialViewRef.current = initialView;

  const [sessionWpm, setSessionWpm] = useState(initialWpm ?? settings.wpm);
  const sessionWpmRef = useRef(sessionWpm);
  sessionWpmRef.current = sessionWpm;
  const settingsWpmRef = useRef(settings.wpm);

  const engineRef = useRef<RsvpEngine | null>(null);
  const wordRef = useRef<WordSnapshot | null>(null);
  const viewRef = useRef<WordView | null>(null);
  const sectionIdxRef = useRef(0);
  /** план 3.5 T4: «Контент» — пройденные static-блоки; ghost — «призрачный» кадр
   * (решение №7: снимается ЛЮБЫМ следующим контролем, позицией не является) */
  const staticsRef = useRef<StaticSnapshot[]>([]);
  const ghostRef = useRef<StaticSnapshot | null>(null);
  const countdownIdRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const countdownOnRef = useRef(false);
  // флаг читаем один раз на mount: per-session setting (spec §10 quality floor)
  const [reducedMotion] = useState(prefersReducedMotion);

  const buildSnap = useCallback((): Snapshot => {
    const p = programRef.current;
    const e = engineRef.current;
    const state: EngineState = e ? e.state : 'idle';
    const idx = Math.max(0, Math.min(sectionIdxRef.current, p.sections.length - 1));
    const snap: Snapshot = {
      state,
      finished: state === 'done',
      wpm: e ? e.wpm : sessionWpmRef.current,
      section: {
        idx,
        heading: p.sections[idx]?.heading ?? null,
        total: p.sections.length,
      },
    };
    if (viewRef.current) snap.view = { ...viewRef.current };
    if (wordRef.current) snap.word = { ...wordRef.current };
    if (staticsRef.current.length > 0) snap.statics = staticsRef.current.map((s) => ({ ...s }));
    if (ghostRef.current !== null) snap.ghost = { ...ghostRef.current };
    if (state === 'awaitSection') {
      snap.awaitingSection = { countdown: countdownOnRef.current };
    } else if (state === 'awaitStatic' && snap.view) {
      const block = p.sections[snap.view.sectionIdx]?.blocks[snap.view.blockIdx];
      if (block?.kind === 'static') snap.awaitingStatic = block.html;
    }
    return snap;
  }, []);

  const [snap, setSnap] = useState<Snapshot>(buildSnap);
  const snapRef = useRef(snap);
  const sync = useCallback(() => {
    const next = buildSnap();
    if (snapEqual(snapRef.current, next)) return;
    snapRef.current = next;
    setSnap(next);
  }, [buildSnap]);

  const stopCountdown = useCallback(() => {
    if (countdownIdRef.current !== null) {
      clearTimeout(countdownIdRef.current);
      countdownIdRef.current = null;
    }
    countdownOnRef.current = false;
  }, []);

  const startCountdown = useCallback(() => {
    if (reducedMotion) return; // §10: reduced motion — только ручное продолжение
    if (countdownIdRef.current !== null) clearTimeout(countdownIdRef.current);
    countdownOnRef.current = true;
    countdownIdRef.current = setTimeout(() => {
      countdownIdRef.current = null;
      countdownOnRef.current = false;
      const e = engineRef.current;
      if (e && e.state === 'awaitSection') e.toggle(); // движок сам даст word+boost
    }, COUNTDOWN_MS);
  }, [reducedMotion]);

  const onEvent = useCallback(
    (ev: EngineEvent) => {
      const p = programRef.current;
      switch (ev.type) {
        case 'word':
          wordRef.current = {
            text: ev.word.text,
            orp: ev.orp,
            ms: ev.ms,
          };
          viewRef.current = ev.view;
          sectionIdxRef.current = ev.view.sectionIdx;
          break;
        case 'static':
          viewRef.current = ev.view;
          sectionIdxRef.current = ev.view.sectionIdx;
          break;
        case 'staticPass': {
          // план 3.5 T4 (решение №5): пропуск статики — событие для таба
          // «Контент»; дедуп по (sectionIdx, blockIdx) — повторный проход
          // (→/⏭ по тому же месту) не множит записи.
          const v = ev.view;
          if (!staticsRef.current.some((s) => s.sectionIdx === v.sectionIdx && s.blockIdx === v.blockIdx)) {
            staticsRef.current.push({ sectionIdx: v.sectionIdx, blockIdx: v.blockIdx, label: ev.label ?? 'code' });
          }
          break;
        }
        case 'ghost': {
          // решение №7: шаг назад через пропущенную статику — временный
          // «призрачный» кадр не меняет позицию прогресса.
          const blk = p.sections[ev.view.sectionIdx]?.blocks[ev.view.blockIdx];
          const html = blk && blk.kind === 'static' ? blk.html : '';
          ghostRef.current = {
            sectionIdx: ev.view.sectionIdx,
            blockIdx: ev.view.blockIdx,
            label: /^\s*<table/i.test(html) ? 'table' : 'code',
          };
          break;
        }
        case 'sectionStart':
          sectionIdxRef.current = ev.sectionIdx;
          break;
        case 'state':
          if (ev.state === 'awaitSection') {
            // boundary section = первая контентная после текущей (движок
            // не называет её в событии — см. nextStep: boundary до enterSection)
            const b = firstContentSection(p, sectionIdxRef.current + 1);
            if (b !== null) sectionIdxRef.current = b;
            startCountdown();
          } else {
            stopCountdown();
          }
          break;
        case 'finished':
          stopCountdown();
          break;
      }
      sync();
    },
    [startCountdown, stopCountdown, sync],
  );

  // диспетчер событий через ref: подписка стабильна, жизненный цикл движка
  // зависим ТОЛЬКО от program (control ruling №2) — пересборка на settings
  // теряла бы позицию.
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  // ── lifecycle: движок живёт столько, сколько program (unmount/program-change
  //    обязан всё снять — vitest self-exit, см. инцидент zombie-timer в ledger).
  //    Единственное исключение (план 3.5): смена рубильника settings.staticHalt —
  //    поле движка readonly, тут сборка НЕ с нулевого seed, а с viewRef (последнее
  //    показанное слово): переключение на лету не теряет позицию.
  const prevEngineKey = useRef<{ program: ReadingProgram; halt: boolean } | null>(null);
  const engineHalt = settings.staticHalt;
  useEffect(() => {
    const haltFlip =
      prevEngineKey.current !== null &&
      prevEngineKey.current.program === program &&
      prevEngineKey.current.halt !== engineHalt;
    prevEngineKey.current = { program, halt: engineHalt };
    const engine = new RsvpEngine(program, {
      wpm: sessionWpmRef.current,
      autoTiming: settingsRef.current.autoTiming,
      staticHalt: engineHalt,
      orpRule: settingsRef.current.orpRule,
      pauseScale: settingsRef.current.pauseScale,
    });
    engineRef.current = engine;
    const keepView = haltFlip ? viewRef.current : null;
    wordRef.current = null;
    viewRef.current = null;
    sectionIdxRef.current = 0;
    // Находка ревью 3.5 №2 (MAJOR): аккумулятор «Контент» (statics) и мираж здесь
    // НЕ сбрасываются. Flip идентичности program без смены сеанса = пересборка из-за
    // boundary (структура/координаты блоков неизменны — контракт Reader), сброс же
    // лишал пройденной статики навсегда («прошли при чтении» врало). Реальный remont
    // Session (новый файл/mtime/restart — см. key в Reader.tsx) создаёт хук заново:
    // refs инициализируются пустым, чистить нечего.
    stopCountdown();
    const off = engine.on((ev) => onEventRef.current(ev));
    const iv = keepView ?? initialViewRef.current;
    if (iv) {
      // план 3.5 T4 (resume-кламп): сохранённая static-позиция (wordIdx −1) при
      // выключенном halt-рубильнике — «стоять» негде, клампим к первому слову
      // после неё. В halt-режиме seek покажет сохранённую карточку.
      const target =
        iv.wordIdx === -1 && !engineHalt
          ? (nextWordViewAfter(program, iv.sectionIdx, iv.blockIdx) ?? iv)
          : iv;
      engine.seek(target.sectionIdx, target.blockIdx, target.wordIdx);
    }
    sync();
    return () => {
      stopCountdown();
      off();
      engine.destroy();
      if (engineRef.current === engine) engineRef.current = null;
    };
  }, [program, engineHalt, sync, stopCountdown]);

  // настройки скорости/тайминга — live, без пересоздания движка. Смена
  // settings.wpm ВЛАДЕЛЦЕМ (панель настроек) — явное указание, оно пишется и в
  // скорость сеанса; наMount эффект ничего не делает, иначе initialWpm
  // (progress.wpm / ?wpm=) молча уступил бы дефолту из store.
  // приёмка 2026-11-13: pauseScale — туда же, масштаб силы пауз живёт без
  // пересборки (следующие слова уже по новой силе; текущий таймер не трогаем,
  // как и при смене wpm).
  useEffect(() => {
    const e = engineRef.current;
    if (!e) return;
    if (settingsWpmRef.current !== settings.wpm) {
      settingsWpmRef.current = settings.wpm;
      setSessionWpm(settings.wpm);
      e.setWpm(settings.wpm);
    }
    e.autoTiming = settings.autoTiming;
    e.setPauseScale(settings.pauseScale);
    sync();
  }, [settings.wpm, settings.autoTiming, settings.pauseScale, sync]);

  // §11 п. 1 (приёмка 2026-11-12): правило точки фиксации — LIVE, без пересборки
  // движка (жизненный цикл ключится только на program/staticHalt). Движок
  // следующее событие word эмитит уже по новому правилу (setOrpRule); ТЕКУЩИЙ
  // кадр пересчитываем здесь же (wordRef + sync), чтобы сплит Stage не ехал.
  useEffect(() => {
    const e = engineRef.current;
    if (!e) return;
    e.setOrpRule(settings.orpRule);
    const w = wordRef.current;
    if (w) wordRef.current = { ...w, orp: orpIndex(w.text, settings.orpRule) };
    sync();
  }, [settings.orpRule, sync]);

  /** нажатие ЛЮБОГО контроля снимает countdown (§10 «обратимый таймер») и
   *  «призрачный» кадр (решение №7: авто-смена на следующем шаге) */
  const press = useCallback(
    (fn: (e: RsvpEngine) => void) => {
      const e = engineRef.current;
      stopCountdown();
      ghostRef.current = null;
      if (e) fn(e);
      sync();
    },
    [stopCountdown, sync],
  );

  const controls = useMemo<ReaderControls>(
    () => ({
      toggle: () => press((e) => e.toggle()),
      // ± скорости — СЕАНСОВАЯ правка: движок сразу, sessionWpm за ним
      // (движок сам клампит: clampWpm, snap 25, 50..1200 — берём e.wpm ПОСЛЕ).
      // В store не пишется — это обязанность панели, не кнопок.
      nudgeWpm: (delta: number) =>
        press((e) => {
          e.setWpm(e.wpm + delta);
          sessionWpmRef.current = e.wpm;
          setSessionWpm(e.wpm);
        }),
      stepFwd: () => press((e) => e.stepForward()),
      stepBack: () => press((e) => e.stepBack()),
      restartSection: () => press((e) => e.restartSection()),
      skipCountdown: () =>
        press((e) => {
          if (e.state === 'awaitSection') e.toggle();
        }),
      // приёмка 2026-11-14 B: клик по главе в табе «Главы». Первая показуемая
      // позиция секции: static-карточка либо первое слово непустого блока. Пустая
      // секция/индекс вне диапазона — no-op (движок трогать нечем, крэша нет).
      // «как после resume»: paused на первом слове, сам НЕ стартуем — если
      // шли игрой, сначала pause (seek внутри playing перезапустил бы таймер).
      jumpToSection: (i: number) =>
        press((e) => {
          const p = programRef.current;
          const s = p.sections[i];
          if (!s) return;
          const bi = s.blocks.findIndex((b) => b.kind === 'static' || b.words.length > 0);
          if (bi < 0) return;
          if (e.state === 'playing') e.pause();
          e.seek(i, bi, 0);
        }),
      jumpNextSection: () =>
        press((e) => {
          // final review 5: из idle чтение ещё не начиналось, «следующий раздел»
          // относительно несуществующей позиции = вход в первое showable (A).
          // Старый цикл от 0 проходил A насквозь — «⏭ съедает первую секцию»,
          // тот же баг, что 30d2215 починил для awaitSection-ветки. Контракт:
          // ⏭ входит в видимую/следующую секцию и НЕ пропускает содержимое.
          if (e.state === 'idle') {
            e.stepForward(); // первое слово A + sectionStart(0) (движок, п.4)
            return;
          }
          // polish task 10: на карточке границы B анонс УЖЕ закреплён в зеркале
          // (sectionIdxRef == B, движок стоит на последнем слове A). Старый цикл
          // «жди другой индекс» съедал B целиком. Новый контракт: ⏭ ВХОДИТ в
          // первую позицию B — ровно один шаг (engine.stepForward проходит
          // карточку, review I3: показывает первое showable слово/static B).
          if (e.state === 'awaitSection') {
            e.stepForward();
            return;
          }
          const start = sectionIdxRef.current;
          // engine.stepForward проходит границы/пустые секции насквозь (review I3);
          // стоп — когда зеркало событий показал другой секционный индекс (или done).
          // 100k итераций — потолок защиты от петли, заведомо больше любой программы.
          for (let guard = 0; guard < 100_000; guard++) {
            e.stepForward();
            if (e.state === 'done' || sectionIdxRef.current !== start) break;
          }
        }),
    }),
    [press],
  );

  return { snap, controls };
}
