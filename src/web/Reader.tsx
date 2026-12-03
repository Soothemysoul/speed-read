import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from 'react';
import { buildReadingProgram } from '../core/buildProgram.ts';
import { clampWpm, type EngineState, type WordView } from '../core/engine.ts';
import { buildWordOffsets, isSameDocument, readingFraction } from '../core/progress.ts';
import { ADAPT_VALUE, PARAM_ADAPT } from '../shared/routes.ts';
import { fetchAdapted, fetchDoc, fetchStat, type DocData, type FetchImpl } from './api.ts';
import {
  loadProgress,
  loadSettings,
  programCounts,
  saveProgress,
  type ProgressVariant,
  type Settings,
} from './store.ts';
import { Chrome, WPM_STEP } from './components/Chrome.tsx';
import { SectionTabs, type TabKey } from './components/Drawers.tsx';
import { Stage } from './components/Stage.tsx';
import { useReader } from './useReader.ts';

/**
 * Reader — страница #/read?file=… (task 11, spec §5/§6): полный файл-цикл.
 *
 *   fetchDoc → error-card | buildReadingProgram → resume-card → сеанс чтения
 *
 * Разделение ответственности:
 *  - Reader (внешний) — СЕТЬ И РЕШЕНИЯ: загрузка, error-card, resume-card,
 *    mtime-опрос/баннер, состояние настроек (дефолты + разовые override);
 *  - Session (внутренний) — ДВИЖОК: useReader + Chrome + Stage, глобальные
 *    хоткеи и прогресс-сейвы. Перемонтируется по ключу (смена файла,
 *    перезагрузка по mtime, выбор в resume-карте), так что позиция всегда
 *    относится к конкретной программе.
 *
 * CONTRACT program-identity (решение контроллера task-89/10 review, правка
 * task-1112 fix r1): program — ССЫЛАЕМО стабильный объект, его мемоизирует
 * ВЛАДЕЛЕЦ: useMemo(build, [content, settings.boundary]). Смена идентичности
 * program пересоздаёт движок, но НЕ обнуляет чтение: boundary меняет только
 * флаги «останавливаться на секции», а структура (секции/блоки/слова) от него
 * не зависит — buildProgram заводит секцию на КАЖДЫЙ заголовок в любом режиме,
 * ⇒ координаты (sectionIdx, blockIdx, wordIdx) переводятся в новую программу
 * один-в-один, и Session пересаживает движок на последнее показанное слово
 * (seedView). После пересборки чтение стоит на паузе: панель настроек, из
 * которой правят boundary, всё равно открыта и глобальные хоткеи гарджены.
 * wpm/palette/fontScale/autoTiming в deps мемо НЕ входят, поэтому движок
 * live-эффектом useReader только перекладывает скорость/авто-тайминги (пиннит
 * тест «смена settings kegль…»).
 *
 * Прогресс (ledger T11a/b живёт в store): saveProgress получает НАСТОЯЩИЕ
 * counts программы, сам клампит view и молчит на идентичной записи. Политика
 * сейва: каждое 10-е ПОКАЗАННОЕ слово + ВХОД в paused / awaitSection /
 * awaitStatic / done, и только если позиция сдвигалась с прошлой записи.
 * Первое показанное слово — базовая точка: resume не порождает лишнюю запись.
 */

/**
 * Опрос mtime: «файл изменился во время чтения» (spec §6). Ходит на GET
 * /api/stat, а НЕ на /api/doc: последний отдаёт всё тело (до 2 МБ) и поднимает
 * файл в «Недавних» (lastOpened = now), так что просто открытая вкладка врала
 * бы список и каждые 5 с тянула контент (review task-1112 I-1).
 */
export const MTIME_POLL_MS = 5000;
/** Период записи прогресса в показанных словах (spec §5 «debounce каждые 10 слов»). */
export const SAVE_EVERY_WORDS = 10;
/**
 * План 4 T5: период поллинга GET /api/adapted в adapted-режиме. 202 — это
 * «job идёт» (ленивый старт тем же GET, отдельного POST нет), UI ходит на тот
 * же URL, пока не ready/error. 1.5 с — компромисс между «полоса живая» и
 * стоимостью запроса к loopback-демону.
 */
export const ADAPT_POLL_MS = 1500;

/**
 * Убрать параметр варианта из hash-ссылки («Читать оригинал» с экрана
 * адаптации → обычный режим без истории назад). Порядок и кодирование
 * остальных параметров сохраняет URLSearchParams.
 */
export function stripAdapt(hash: string): string {
  const q = hash.indexOf('?');
  if (q === -1) return hash;
  const params = new URLSearchParams(hash.slice(q + 1));
  if (!params.has(PARAM_ADAPT)) return hash;
  params.delete(PARAM_ADAPT);
  return hash.slice(0, q + 1) + params.toString();
}

/** codes → строки error-card: spec §6 + §2.2 (коды сервера) + network. */
const ERROR_REASONS: Record<string, string> = {
  not_abs: 'нужен абсолютный путь',
  ext: 'не markdown: можно .md, .markdown, .mdown, .txt',
  size: 'файл больше 2 МБ',
  missing: 'файл не найден',
  not_found: 'файл не найден',
  symlink: 'symlink ведёт в файл не того типа',
  network: 'демон недоступен',
};

/** Причина отказа; неизвестный код отдаём как есть (клиенту честнее молчания). */
export function errorReason(code: string): string {
  return ERROR_REASONS[code] ?? code;
}

/** Разовые переопределения из ссылки CLI (?wpm=, ?flow=) — поля, не уезжающие в store. */
export interface SessionOverride {
  wpm?: number;
  flow?: boolean;
}

/**
 * Разовые переопределения из ссылки CLI (spec §2.1): --wpm → скорость сеанса,
 * --no-pause-headings (flow=1) → границы выключены, flow=0 → «на всех».
 * Возвращает НОВЫЙ объект, вход не мутируется.
 *
 * Ключевое слово — РАЗОВЫЕ: живут они в отдельном состоянии Reader (override),
 * а не в пользовательских дефолтах, и в sr.settings не записываются даже после
 * правки другого поля панели (review task-1112 I-2).
 */
export function readerSettings(base: Settings, o: SessionOverride): Settings {
  const next = { ...base };
  if (o.wpm !== undefined && Number.isFinite(o.wpm)) next.wpm = clampWpm(o.wpm);
  if (o.flow !== undefined) next.boundary = o.flow ? 'off' : 'all';
  return next;
}

/**
 * CSS карточек Reader (error/resume/mtime-баннер) — те же токены --bg..--amber
 * и та же типографика, что у Chrome/Stage: карта — часть читалки, а не
 * отдельный экран. Классы намеренно свои (reader-*), чтобы не сталкиваться
 * с .app/.card макета (их рисуют Chrome/Stage).
 */
export const READER_CSS = `
.reader{display:flex;flex-direction:column;align-items:center;gap:14px;font-family:'Golos Text',system-ui,sans-serif}
.reader-msg{width:min(92vw,var(--appw,900px));background:var(--bg);color:var(--text);border:1px solid var(--line);border-radius:16px;padding:16px;display:flex;flex-direction:column;gap:12px;box-shadow:0 24px 70px rgb(0 0 0/.55)}
.reader-msg .t{font-size:17px;color:var(--amber)}
.reader-msg .why{font-size:13px;color:var(--dim);margin:0}
.reader-msg .row{display:flex;gap:8px;flex-wrap:wrap;margin-top:2px}
.reader-btn{border:1px solid var(--line);background:var(--panel);color:var(--text);border-radius:10px;padding:7px 14px;font:inherit;font-size:13px;cursor:pointer;transition:.12s}
.reader-btn:hover{border-color:var(--text)}
.reader-btn:active{transform:scale(.96)}
.reader-btn:focus-visible{outline:2px solid var(--orp);outline-offset:2px}
.reader-btn.primary{border-color:var(--prog);color:var(--prog);font-weight:600}
.reader-status{font-size:12px;color:var(--dim)}
.mtime-banner{width:min(92vw,var(--appw,900px));display:flex;align-items:center;gap:10px;flex-wrap:wrap;background:color-mix(in srgb,var(--amber) 12%,var(--panel));border:1px solid var(--amber);border-radius:12px;padding:8px 12px;font-size:12.5px;color:var(--text)}
.mtime-banner .grow{flex:1 1 auto}
/* план 4 T5: note-строка под хедером Chrome (внутри карточки) + полоса адаптации */
.adapt-note{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:6px 14px;background:color-mix(in srgb,var(--amber) 12%,var(--panel));border-bottom:1px solid var(--amber);font-size:11.5px;color:var(--text)}
.adapt-note .grow{flex:1 1 auto}
.adapt-note .reader-btn{padding:3px 10px;font-size:11.5px}
.adapt-bar{height:6px;border-radius:3px;background:var(--line);overflow:hidden}
.adapt-bar i{display:block;height:100%;background:var(--prog);transition:width .3s}
@media (prefers-reduced-motion: reduce){.reader-btn,.reader-btn:active{transition:none;transform:none}}
`;

// ── план 3.5 T4: табы «Контент» / «Ссылки» — переехали в components/Drawers.tsx ──
// (приёмка 2026-11-13 #5: реюзабельный компонент для редактора; DOM-пины и
// поведение прежние). Реэкспорт — публичный API Reader.tsx не разъезжается.

export { DRAWER_CSS, TAB_ICONS, nextTab, SectionTabs } from './components/Drawers.tsx';
export type { TabKey, SectionTabsProps } from './components/Drawers.tsx';

// ── Session: движок + UI + клавиатура + прогресс ─────────────────────────────

const STOP_STATES: readonly EngineState[] = ['paused', 'awaitSection', 'awaitStatic', 'done'];
const isStop = (s: EngineState): boolean => STOP_STATES.includes(s);

/**
 * Поля/кнопки, на которых глобальные хоткеи обязаны молчать (task-10 review
 * Min-2). I-2 (final review): у КНОПКИ глушатся ТОЛЬКО Space/Enter — их кнопка
 * активирует сама, и двойной вызов (клик + хоткей) был бы хуже. Стрелки и R на
 * focused button обязаны работать: клик по ▶ оставляет фокус на <button>, и
 * раньше после этого не работала ни одна стрелка (сценарий Orca-вкладки).
 */
const BUTTON_OWN_KEYS: readonly string[] = [' ', 'Spacebar', 'Enter'];

function isInteractiveTarget(t: EventTarget | null, key: string): boolean {
  if (!(t instanceof Element)) return false;
  if (t.closest('input, select, textarea, [contenteditable]')) return true;
  return BUTTON_OWN_KEYS.includes(key) && t.closest('button') !== null;
}

/** Панель настроек открыта: Chrome выставляет data-panel-open на своём корне. */
function settingsPanelOpen(): boolean {
  return document.querySelector('[data-panel-open]') !== null;
}

interface SessionProps {
  program: ReturnType<typeof buildReadingProgram>;
  settings: Settings;
  doc: DocData;
  /** точка старта сеанса (выбор в resume-карте); дальше позицию держит seedView */
  initialView?: WordView;
  /** M-C: скорость сеанса (nudge/панель), а при её отсутствии — progress.wpm */
  initialWpm?: number;
  /** M-C: хук докладывает движковую скорость наверх — она и есть сеансовая */
  onWpm(wpm: number): void;
  /** new Session после «␣ — заново» с конца: сразу играем (prototype-v6 toggle) */
  autoplay?: boolean;
  /** гасит одноразовость autoplay: стартуя, сеанс сообщает владельцу «я стартовал» */
  onStarted(): void;
  onSettings(patch: Partial<Settings>): void;
  /** «␣ — заново» на end-card: пересоздать сеанс, не трогая загрузку файла */
  onRestart(): void;
  /**
   * план 4 T5: вариант читаемого текста — прогресс пишется под соответствующий
   * ключ (adapted — с суффиксом #adapted, оригиналы и старые записи не трогает).
   */
  variant: ProgressVariant;
  /** план 4 T5: строка под хедером Chrome («⚙ текст пересказан ИИ… · [оригинал]») */
  headerNote?: ReactNode;
  /**
   * приёмка 2026-11-14 C: controlled-состояние полки (какой таб открыт) —
   * живёт ВЛАДЕЛЕЦ вне Session, открытая полка переживает «Заново»,
   * mtime-reload и выбор в resume-карте.
   */
  drawerTab: TabKey;
  onDrawerTab(tab: TabKey): void;
}

function Session({
  program,
  settings,
  doc,
  initialView,
  initialWpm,
  onWpm,
  autoplay,
  onStarted,
  onSettings,
  onRestart,
  variant,
  headerNote,
  drawerTab,
  onDrawerTab,
}: SessionProps): ReactElement {
  /*
   * seedView — позиция, на которую сеанс пересаживает движок при пересборке
   * программы (смена boundary): last known view, а на первом монтировании —
   * выбор точки старта (resume-карта). ЧИТАЕТСЯ во время render, обновляется
   * в effect после commit ⇒ на момент пересборки в нём ровно последнее
   * показанное слово (review task-1112 I-3: терять его было не за что).
   */
  const seedView = useRef<WordView | undefined>(initialView);
  const { snap, controls } = useReader(program, settings, seedView.current, initialWpm);
  const counts = useMemo(() => programCounts(program), [program]);

  // M-C: сеансовая скорость живёт ВЛАДЕЛЕЦ движка, а не только в хуке: Session
  // пересоздаётся на mtime-reload, restart и выбор в resume-карте, и без этого
  // эффекта каждое такое пересоздание возвращало бы sr.settings.wpm.
  useEffect(() => {
    onWpm(snap.wpm);
  }, [snap.wpm, onWpm]);

  useEffect(() => {
    if (snap.view) seedView.current = snap.view;
  }, [snap.view]);

  // абсолютный ordinal каждого слова программы → и прогресс-бар, и счётчик сейва
  const offsets = useMemo(() => buildWordOffsets(program), [program]);

  // ── прогресс: каждые SAVE_EVERY_WORDS показанных слов + вход в stopped ──
  // Счётчик — по АБСОЛЮТНОМУ ordinal'у слова, а не по числу ре-рендеров:
  // несколько setTimeout'ов в одном act() бачатся в один render (snapshot
  // приходит последний), и счётчик «плюс один на effect» недосчитался бы слов.
  const lastWritten = useRef<number | null>(null);
  const prevState = useRef<EngineState>(snap.state);

  useEffect(() => {
    const v = snap.view;
    if (!v) return;
    const at = (view: WordView): number =>
      (offsets.starts[view.sectionIdx]?.[view.blockIdx] ?? 0) + Math.max(0, view.wordIdx);
    const ord = at(v);
    if (lastWritten.current === null) {
      // базовая точка: первое показанное слово (в т.ч. restored-позиция) — НЕ пишем
      lastWritten.current = ord;
      prevState.current = snap.state;
      return;
    }
    const moved = ord !== lastWritten.current;
    const enteredStop = isStop(snap.state) && !isStop(prevState.current);
    prevState.current = snap.state;
    if (!moved) return;
    if (Math.abs(ord - lastWritten.current) < SAVE_EVERY_WORDS && !enteredStop) return;
    lastWritten.current = ord;
    saveProgress(doc.path, doc.mtimeMs, v, snap.wpm, counts, variant);
  }, [snap, counts, doc.path, doc.mtimeMs, offsets, variant]);

  // ── глобальные хоткеи: bubble-фаза (capture на window обошёл бы гарды Chrome) ──
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.repeat) return; // зажатая клавиша не должна спамить toggle
      if (settingsPanelOpen()) return;
      if (isInteractiveTarget(e.target, e.key)) return; // фокус в поле/кнопке — не наш кейс
      if (e.code === 'Space' || e.key === ' ') {
        e.preventDefault();
        // prototype-v6 toggle(): «конец» + Space = перечитать документ с нуля
        if (snap.state === 'done') onRestart();
        else controls.toggle();
        return;
      }
      switch (e.key) {
        case 'ArrowUp':
          e.preventDefault();
          controls.nudgeWpm(WPM_STEP);
          break;
        case 'ArrowDown':
          e.preventDefault();
          controls.nudgeWpm(-WPM_STEP);
          break;
        case 'ArrowRight':
          e.preventDefault();
          controls.stepFwd();
          break;
        case 'ArrowLeft':
          e.preventDefault();
          controls.stepBack();
          break;
        case 'r':
        case 'R':
        case 'к':
        case 'ь':
          controls.restartSection();
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [controls, snap.state, onRestart]);

  // «␣ — заново» с конца: перемонтированный сеанс сразу стартует (иначе
  // первый пробел уходил бы в пустоту). Флаг снимается onStarted(), чтобы
  // последующие remount'ы (напр. смена boundary) НЕ начинали чтение сами.
  const { toggle } = controls;
  useEffect(() => {
    if (!autoplay) return;
    onStarted();
    toggle();
  }, [autoplay, onStarted, toggle]);

  return (
    <Chrome
      snap={snap}
      controls={controls}
      settings={settings}
      onSettings={onSettings}
      filename={doc.path}
      progress={readingFraction(offsets, snap.view)}
      headerNote={headerNote}
      // fix-приёмка 2026-11-15 v5: открытая полка резервирует низ вьюпорта в
      // drag-капах (панель больше не клампится на табы сама — см. Drawers.tsx)
      shelfOpen={drawerTab !== null}
      // fix-приёмка: полка табов — МЕЖДУ треком прогресса и контролами,
      // не children (children = только сцена). приёмка 2026-11-14 B/C: таб
      // «Главы» (активная = позиция сеанса, клик = jumpToSection), открытость
      // controlled сверху — полка переживает перемонты Session
      shelf={
        <SectionTabs
          program={program}
          statics={snap.statics ?? []}
          activeSection={snap.view?.sectionIdx ?? null}
          onJumpSection={controls.jumpToSection}
          tab={drawerTab}
          onTabChange={onDrawerTab}
        />
      }
    >
      <Stage
        snap={snap}
        settings={settings}
        onActivate={() => controls.toggle()}
        onRestart={onRestart}
      />
    </Chrome>
  );
}

// ── Reader: сеть, карты, mtime-баннер, настройки ─────────────────────────────

export interface ReaderProps {
  /** абсолютный путь из hash-роутера (CLI кладёт его в ?file=) */
  file: string;
  /** разовое переопределение скорости из ссылки (?wpm=) */
  wpm?: number;
  /** разовое «читать без остановок на заголовках» (?flow=1) */
  flow?: boolean;
  /**
   * план 4 T5: вариант «адаптировано» из ссылки (?adapt=1, CLI --adapt):
   * вместо /api/doc грузим GET /api/adapted (202 = поллинг, см. ADAPT_POLL_MS).
   */
  adapt?: boolean;
  /** инъекция fetch для тестов (api.ts стиль) */
  fetchImpl?: FetchImpl;
}

type Phase =
  | { kind: 'loading' }
  | { kind: 'error'; code: string }
  /** adapted-режим: job идёт, сервер рапортует done/total секций (202) */
  | { kind: 'adapting'; done: number; total: number }
  /** adapted-режим: 500 adapt_failed — плашка с detail, «повторить»/«оригинал» */
  | { kind: 'adapt_failed'; detail?: string; retry: () => void }
  | {
      kind: 'loaded';
      doc: DocData;
      resume: WordView | null;
      savedWpm?: number;
      /** какой вариант текста открыт — определяет ключ прогресса (store) */
      variant: ProgressVariant;
    };

export function Reader({ file, wpm, flow, adapt, fetchImpl }: ReaderProps): ReactElement {
  /*
   * Настройки — ДВА разных мира (review task-1112 I-2):
   *  - base     — пользовательские дефолты; единственное, что имеет право
   *               уехать в sr.settings (пишет сам Chrome, мержа в store);
   *  - override — разовые переопределения из ссылки CLI (?wpm=, ?flow=);
   *               живут ТОЛЬКО в этом компоненте и в store не попадают ни при
   *               каких правках панели; явная же правка соответствующего поля
   *               в панели override перебивает его (пользователь сказал громче).
   * Движку и UI отдаётся производный объект readerSettings(base, override).
   */
  const [base, setBase] = useState<Settings>(loadSettings);
  const [override, setOverride] = useState<SessionOverride>({ wpm, flow });
  const settings = useMemo(() => readerSettings(base, override), [base, override]);
  /*
   * M-C (final review): СЕАНСОВАЯ скорость. Дефолт — settings.wpm; ↓/↑ и ±
   * в Chrome, progress.wpm при resume и ?wpm= из ссылки правят её, а В STORE
   * она не уезжает никогда (store трогает только панель). Живёт она в Reader,
   * а не в Session, потому что Session пересоздаётся на mtime-reload, restart
   * и выбор в resume-карте — иначе каждое такое пересоздание откатывало бы
   * читателя к sr.settings.wpm (собственно M-C: «скорость, изменённая через
   * ↑/↓, теряется»). Цепочка приоритетов: URL ?wpm > progress.wpm >
   * settings.wpm > 425; явная правка панели громче всех (live-эффект useReader).
   */
  const [sessionWpm, setSessionWpm] = useState<number | undefined>(undefined);
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  /** выбор точки старта (null — resume-card ещё не отвечена) */
  const [start, setStart] = useState<{ view?: WordView } | null>(null);
  /** пересборка сеанса: перезагрузка по mtime */
  const [nonce, setNonce] = useState(0);
  /** «␣ — заново» с конца документа: новый сеанс на том же файле */
  const [epoch, setEpoch] = useState(0);
  /** autoplay уже отработал (одноразовый флаг для перемонтированного сеанса) */
  const [startedEpoch, setStartedEpoch] = useState(-1);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const [changed, setChanged] = useState<number | null>(null);
  /**
   * приёмка 2026-11-14 C: открытость полки «Контент/Главы/Ссылки» живёт ЗДЕСЬ,
   * а не в Session — «Заново» (epoch), mtime-reload (nonce) и выбор в
   * resume-карте пересоздают сеанс ключом, но открытый таб остаётся.
   */
  const [drawerTab, setDrawerTab] = useState<TabKey>(null);
  /** план 4 T5: 503 no_llm_config — плашка «gateway не настроен, читаем оригинал» */
  const [noticeNollm, setNoticeNollm] = useState(false);
  /**
   * план 4 T5: кэш двух вариантов текста для баннера «оригинал ⇄ адаптированный»
   * (переключение без повторной сети; /api/adapted за время сеанса статичен —
   * серверный кэш ключуется mtime, пересборка = перезапуск sr).
   */
  const adaptedRef = useRef<DocData | null>(null);
  const originalRef = useRef<DocData | null>(null);

  // разовые переопределения из ссылки — при входе в файл и при его смене
  useEffect(() => {
    setBase(loadSettings());
    setOverride({ wpm, flow });
  }, [file, wpm, flow]);

  // ── загрузка документа (plan 4 T5: два маршрута — /api/doc или /api/adapted) ──
  useEffect(() => {
    let dead = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    setPhase({ kind: 'loading' });
    setStart(null);
    setChanged(null);
    setDismissed(null);
    setNoticeNollm(false);
    adaptedRef.current = null;
    originalRef.current = null;

    /** обычный цикл /api/doc; noticeNollm — плашка после 503-фолбэка адаптированного входа */
    const loadDoc = (nollm: boolean): void => {
      fetchDoc(file, fetchImpl).then((r) => {
        if (dead) return;
        if (!r.ok) {
          setPhase({ kind: 'error', code: r.code });
          return;
        }
        originalRef.current = r.data;
        const saved = loadProgress(r.data.path, 'original');
        const same = saved && isSameDocument(saved, r.data.path, r.data.mtimeMs) ? saved : null;
        setPhase({
          kind: 'loaded',
          doc: r.data,
          resume: same ? same.view : null,
          savedWpm: same?.wpm,
          variant: 'original',
        });
        if (same === null) setStart({});
        setNoticeNollm(nollm);
      });
    };

    if (adapt !== true) {
      loadDoc(false);
    } else {
      /*
       * Adapted-вход (#/read?file=…&adapt=1): GET /api/adapted, 202 = job идёт —
       * поллинг тем же GET каждые ADAPT_POLL_MS (ленивый старт на сервере,
       * POST только при повторе после ошибки). 503 no_llm_config → авто-фолбэк на /api/doc с
       * плашкой; 500 adapt_failed → плашка «повторить/оригинал»; прочие коды
       * (400/404/413/network) — обычная error-card, как у /api/doc.
       * mtimeMs синтетического adapted-документа = 0: у /api/adapted mtime нет,
       * adapted-прогресс ключуется путём + суффиксом и живёт до смены ссылки.
       */
      const poll = (retry = false): void => {
        fetchAdapted(file, fetchImpl, retry).then((a) => {
          if (dead) return;
          if (a.kind === 'adapting') {
            setPhase({ kind: 'adapting', done: a.done, total: a.total });
            timer = setTimeout(poll, ADAPT_POLL_MS);
            return;
          }
          if (a.kind === 'ready') {
            const doc: DocData = { path: file, mtimeMs: 0, size: a.content.length, content: a.content };
            adaptedRef.current = doc;
            const saved = loadProgress(doc.path, 'adapted');
            const same = saved && isSameDocument(saved, doc.path, doc.mtimeMs) ? saved : null;
            setPhase({
              kind: 'loaded',
              doc,
              resume: same ? same.view : null,
              savedWpm: same?.wpm,
              variant: 'adapted',
            });
            if (same === null) setStart({});
            return;
          }
          if (a.code === 'no_llm_config') {
            loadDoc(true);
            return;
          }
          if (a.code === 'adapt_failed') {
            setPhase({
              kind: 'adapt_failed',
              detail: a.detail,
              retry: () => {
                setPhase({ kind: 'loading' });
                poll(true);
              },
            });
            return;
          }
          setPhase({ kind: 'error', code: a.code });
        });
      };
      poll();
    }
    return () => {
      dead = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [file, fetchImpl, nonce, adapt]);

  const onSettings = useCallback((patch: Partial<Settings>): void => {
    setBase((s) => ({ ...s, ...patch }));
    if (patch.wpm === undefined && patch.boundary === undefined) return;    // явный выбор в панели сильнее разового ?wpm=/?flow=: снимаем override,
    // иначе сеанс навсегда останется на ссылочной скорости (см. тест правки)
    setOverride((o) => {
      if (o.wpm === undefined && o.flow === undefined) return o;
      const next: SessionOverride = { ...o };
      if (patch.wpm !== undefined) next.wpm = undefined;
      if (patch.boundary !== undefined) next.flow = undefined;
      return next;
    });
  }, []);

  const reload = useCallback((): void => {
    setNonce((n) => n + 1);
  }, []);

  const restart = useCallback((): void => {
    // «␣ — заново» на end-card — ЯВНАЯ просьба читать документ ЗАНОВО:
    // снимаем resume-точку (start.view), иначе перемонтированный Session
    // посеется сохранённой позицией и стартует с неё, а не с истинного
    // начала (carried minor, review task-1112). restartSection (R) — не
    // трогает: это пересказ раздела внутри того же сеанса, не новый сеанс.
    setStart({});
    setEpoch((n) => n + 1);
  }, []);

  const goHome = useCallback((): void => {
    window.location.hash = '#/';
  }, []);

  const markStarted = useCallback((): void => {
    setStartedEpoch(epoch);
  }, [epoch]);

  /*
   * ── план 4 T5: переключение вариант ⇄ оригинал внутри adapted-входа ──────
   * Оба текста уже получены с сервера хотя бы раз (adaptedRef/originalRef),
   * переключение — чистая локальная подмена phase.doc + перезачёт resume по
   * СВОЕМУ прогресс-ключу варианта (store: <enc(path)> vs <enc(path#adapted)>).
   * Сессия пересоздаётся ключом (в key входит variant): позиции разных
   * вариантов — разные программы, переносить view один-в-один нельзя.
   */
  const applyVariant = useCallback((target: DocData, variant: ProgressVariant): void => {
    const saved = loadProgress(target.path, variant);
    const same = saved && isSameDocument(saved, target.path, target.mtimeMs) ? saved : null;
    setStart(null);
    setChanged(null);
    setDismissed(null);
    setPhase({
      kind: 'loaded',
      doc: target,
      resume: same ? same.view : null,
      savedWpm: same?.wpm,
      variant,
    });
    if (same === null) setStart({});
  }, []);

  /*
   * «оригинал» из баннера: /api/doc ещё не качали — качаем один раз (результат
   * в originalRef, обратная кнопка «адаптированный» — без сети). Отказ загрузки
   * оригинала — обычная error-card: файл мог умереть между запросами.
   */
  const showOriginalFromBanner = useCallback((): void => {
    if (originalRef.current !== null) {
      applyVariant(originalRef.current, 'original');
      return;
    }
    fetchDoc(file, fetchImpl).then((r) => {
      if (!r.ok) {
        setPhase({ kind: 'error', code: r.code });
        return;
      }
      originalRef.current = r.data;
      applyVariant(r.data, 'original');
    });
  }, [file, fetchImpl, applyVariant]);

  const showAdaptedFromBanner = useCallback((): void => {
    if (adaptedRef.current !== null) applyVariant(adaptedRef.current, 'adapted');
  }, [applyVariant]);

  /** «Читать оригинал» с экранов adapting/adapt_failed: тот же URL без adapt=1 */
  const goOriginalMode = useCallback((): void => {
    const next = stripAdapt(window.location.hash);
    if (next === window.location.hash) return;
    // replaceState (не location.hash =): назад по кнопке не должно кидать в adapted-вход
    window.history.replaceState(null, '', next);
    // replaceState НЕ порождает hashchange сам — доставляем вручную, слушатель один (App)
    window.dispatchEvent(new Event('hashchange'));
  }, []);

  // program — стабильная идентичность: только контент + уровень границ (contract useReader)
  const doc = phase.kind === 'loaded' ? phase.doc : null;
  const program = useMemo(
    () => (doc === null ? null : buildReadingProgram(doc.content, { boundary: settings.boundary })),
    [doc, settings.boundary],
  );

  // ── mtime-опрос: только на загруженном файле, пауза на скрытой вкладке ──
  const baseline = doc?.mtimeMs ?? null;
  useEffect(() => {
    // план 4 T5: в adapted-входе опрос выключен намеренно — adapted-тексту нет
    // своего mtime (синтетический 0 давал бы вечный «файл изменён»), а
    // «пересобрать» вариант нельзя: серверный кэш ключуется mtime файла, смена
    // файла = новый job после перезапуска sr (--adapt). Баннер перезагрузки тут
    // врал бы, что перезагрузка пересоберёт пересказ.
    if (baseline === null || adapt === true) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    const check = (): void => {
      // Лёгкий /api/stat: тело файла не тянем, recents на сервере не двигаем
      // (GET /api/doc трогает lastOpened — review task-1112 I-1).
      fetchStat(file, fetchImpl).then((r) => {
        if (!r.ok || r.data.mtimeMs === baseline || r.data.mtimeMs === dismissed) return;
        setChanged(r.data.mtimeMs);
      });
    };
    const stop = (): void => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    const onVisibility = (): void => {
      if (document.hidden) stop();
      else {
        check(); // вернулись — проверяем сразу, не дожидаясь следующего интервала
        timer = setInterval(check, MTIME_POLL_MS);
      }
    };
    if (!document.hidden) timer = setInterval(check, MTIME_POLL_MS);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [file, fetchImpl, baseline, dismissed, adapt]);

  const mtimeBanner =
    changed === null ? null : (
      <div key="mtime" data-testid="mtime-banner" className="mtime-banner" role="status">
        <span className="grow">файл изменён — перезагрузить?</span>
        <button className="reader-btn primary" data-testid="mtime-reload" onClick={reload}>
          Перезагрузить
        </button>
        <button
          className="reader-btn"
          data-testid="mtime-keep"
          onClick={() => {
            setDismissed(changed);
            setChanged(null);
          }}
        >
          Оставить
        </button>
      </div>
    );

  const body: ReactElement[] = [
    <style key="css" data-reader dangerouslySetInnerHTML={{ __html: READER_CSS }} />,
  ];
  if (mtimeBanner !== null) body.push(mtimeBanner);

  // план 4 T5: 503 no_llm_config — авто-фолбэк на /api/doc произошёл, объясняем почему
  if (noticeNollm) {
    body.push(
      <div key="nollm" data-testid="nollm-plate" className="mtime-banner" role="status">
        <span className="grow">gateway не настроен (SR_LLM_KEY/config.json), читаем оригинал</span>
      </div>,
    );
  }

  if (phase.kind === 'loading') {
    body.push(
      <div key="st" data-testid="reader-status" className="reader-status">
        загрузка
      </div>,
    );
  } else if (phase.kind === 'adapting') {
    /*
     * Экрaн прогресса: серверный job режет документ по секциям, 202 докладывает
     * done/total — полоса растёт между поллингами (ADAPT_POLL_MS). Кнопка
     * «Читать оригинал» выводит из adapted-входа заменой hash (не history back).
     */
    const pct = phase.total > 0 ? Math.min(1, phase.done / phase.total) : 0;
    body.push(
      <div key="adapting" data-testid="adapting-card" className="reader-msg" role="status">
        <p className="t" data-testid="adapting-text">
          ИИ адаптирует… {phase.done}/{phase.total} секций
        </p>
        <div className="adapt-bar" aria-hidden="true">
          <i data-testid="adapt-fill" style={{ width: `${Math.round(pct * 100)}%` }} />
        </div>
        <div className="row">
          <button className="reader-btn" data-testid="adapting-original" onClick={goOriginalMode}>
            Читать оригинал
          </button>
        </div>
      </div>,
    );
  } else if (phase.kind === 'adapt_failed') {
    body.push(
      <div key="afail" data-testid="adapt-failed" className="reader-msg" role="alert">
        <p className="t">Адаптация не удалась</p>
        <p className="why">{phase.detail ?? 'неизвестная ошибка gateway'}</p>
        <div className="row">
          <button className="reader-btn primary" data-testid="adapt-retry" onClick={phase.retry}>
            Повторить
          </button>
          <button className="reader-btn" data-testid="adapt-original" onClick={goOriginalMode}>
            Читать оригинал
          </button>
        </div>
      </div>,
    );
  } else if (phase.kind === 'error') {
    body.push(
      <div key="err" data-testid="reader-error" className="reader-msg" role="alert">
        <p className="t">Файл не открылся</p>
        <p className="why">{errorReason(phase.code)}</p>
        <div className="row">
          <button className="reader-btn" data-testid="reader-error-close" onClick={goHome}>
            Закрыть
          </button>
        </div>
      </div>,
    );
  } else if (start === null && phase.resume !== null) {
    const view = phase.resume;
    const heading = program?.sections[view.sectionIdx]?.heading ?? String(view.sectionIdx + 1);
    body.push(
      <div key="resume" data-testid="resume-card" className="reader-msg">
        <p className="t" data-testid="resume-text">
          Продолжить с §{heading},{' '}
          {/* polish task 9: wordIdx −1 — соглашение о static-позиции (engine ↔
              progress): слова там нет, «слово 0» врало читателю */}
          {view.wordIdx === -1 ? '… (таблица/код)' : `слово ${view.wordIdx + 1}`}
        </p>
        <div className="row">
          <button
            className="reader-btn primary"
            data-testid="resume-continue"
            onClick={() => {
              setStart({ view });
              // M-C: progress.wpm — сеансовая скорость ПОСЛЕДНЕГО чтения этого
              // файла; ссылка ?wpm= громче (её уже несет в settings.override).
              if (wpm === undefined && phase.savedWpm !== undefined) setSessionWpm(phase.savedWpm);
            }}
          >
            Продолжить
          </button>
          <button className="reader-btn" data-testid="resume-fresh" onClick={() => setStart({})}>
            Сначала
          </button>
        </div>
      </div>,
    );
  } else if (phase.kind === 'loaded' && program !== null) {
    const loadedDoc = phase.doc;
    /*
     * план 4 T5: баннер под хедером для adapted-входа. Честность важнее красоты:
     * пересказ ИИ обязан быть помечен, пока читается; при переключении на
     * оригинал («читаете оригинал») остаётся кнопка вернуться. После 503-фолбэка
     * adapted-текста нет — баннер не показываем (плашка nollm всё объясняет).
     */
    const headerNote =
      adapt === true && (phase.variant === 'adapted' || adaptedRef.current !== null) ? (
        <div className="adapt-note" data-testid="adapt-banner">
          {phase.variant === 'adapted' ? (
            <>
              <span className="grow">⚙ текст пересказан ИИ — проверяйте факты</span>
              <button className="reader-btn" data-testid="banner-original" onClick={showOriginalFromBanner}>
                оригинал
              </button>
            </>
          ) : (
            <>
              <span className="grow">читаете оригинал</span>
              <button className="reader-btn" data-testid="banner-adapted" onClick={showAdaptedFromBanner}>
                адаптированный
              </button>
            </>
          )}
        </div>
      ) : null;
    // Ключ = «какой сеанс». boundary в нём НЕТ: смена границ — это новая
    // идентичность program (движок пересоздаётся внутри), но НЕ новый сеанс:
    // позиция переносится seedView'ом (review task-1112 I-3). variant — В ключе:
    // оригинал и пересказ — разные программы, сеанс между ними не переносится.
    body.push(
      <Session
        key={`${loadedDoc.path}:${loadedDoc.mtimeMs}:${nonce}:${epoch}:${phase.variant}:${start?.view ? 'r' : 'f'}`}
        program={program}
        settings={settings}
        doc={loadedDoc}
        initialView={start?.view}
        initialWpm={sessionWpm}
        onWpm={setSessionWpm}
        autoplay={epoch > 0 && startedEpoch !== epoch}
        onStarted={markStarted}
        onSettings={onSettings}
        onRestart={restart}
        variant={phase.variant}
        headerNote={headerNote}
        drawerTab={drawerTab}
        onDrawerTab={setDrawerTab}
      />,
    );
  }

  return (
    <main
      data-testid="reader"
      data-file={file}
      data-wpm={wpm}
      data-flow={flow}
      data-adapt={adapt === true ? ADAPT_VALUE : undefined}
      className="reader"
      // приёмка 2026-11-13: --appw — ширина панели (settings.panelWidth), её читают
      // .reader-msg/.mtime-banner (min(92vw,var(--appw,900px))); в .chrome Chrome
      // выставляет свою копию — переменная наследуется детям, both roots stay in sync
      style={{ '--appw': `${settings.panelWidth}px` } as CSSProperties}
    >
      {body}
    </main>
  );
}
