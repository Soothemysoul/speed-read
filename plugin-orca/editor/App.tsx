/**
 * RSVP-сцена внутри вкладки редактора Орки — ПАРИТЕТ с SPA через реюз
 * настоящих компонентов:
 *  - Chrome.tsx — header (имя + «§ N/M»), строка секции, трек прогресса,
 *    footer с SVG-иконками (play/pause/restart/next/±wpm/⚙), wpm-flash,
 *    панель настроек (SettingsPanel, включая uiScale/panelWidth/пресеты —
 *    zoom и --appw на корне Chrome) и применение палитр A–F (theme.ts);
 *  - Stage.tsx — сцена как есть (рельсы/перекрестие/фит/end-card);
 *  - Drawers.tsx — полка «Контент/Ссылки» (SectionTabs) в слоте shelf Chrome;
 *  - useReader + store.ts (DEFAULT/loadSettings/saveSettings) — движок и
 *    настройки в localStorage sr.settings.*, общие с SPA (одна пользовательская
 *    воля: поменял палитру здесь — она и там).
 *
 * НЕ реюзаем Reader.tsx целиком: сеть/api/роуты/progress-карта недоступны в
 * изолированном кадре (network-fence). Поэтому:
 *  - ПРОГРЕСС позиции не сохраняем — редактор ephemeral: позиция живёт только
 *    в seedRef (внешняя правка файла и смена boundary пересаживают движок на
 *    последнее показанное слово, с начала читать не надо);
 *  - полка «Контент/Ссылки» — реюзнутый Drawers.tsx (SectionTabs), ровно как
 *    в SPA Reader: shelf под футером, unread-бейдж из snap.statics, ghost и
 *    «Ссылки» из program.references — всё свои же данные сеанса;
 *  - «театр» общий с SPA (settings.theater из store): Chrome сам тонит хром
 *    playing-классом, редактор его больше не принудительно не выключает;
 *  - глобальные клавиша-гарды (панель открыта / фокус в поле) — дословная
 *    копия неэкспортируемых хелперов Reader.tsx, контракт Chrome описан в
 *    его шапке (bubble-фаза + data-panel-open).
 *
 * Два режима чтения («Как есть» / «Адаптировано»): кадр без сети, поэтому
 * адаптация идёт через worker-мост (editor/adapt-bridge.ts → src/adapt.ts →
 * демон /api/adapt-text). Сегмент-контролл рисуется в слоте headerNote —
 * ровно под header Chrome, без правок реюзнутого Chrome.tsx. Готовый текст
 * пересобирает программу и ПЕРЕСОЗДАЁТ сеанс (key включает режим — позиция
 * сеанса обнуляется, движок новый); «Как есть» — мгновенный возврат (оригинал
 * в памяти). Прогресс — события worker'а adapt-progress/adapt-ready/adapt-error.
 *
 * Смена boundary пересобирает программу (program-identity контракт useReader);
 * «в начало» — пересоздание сеанса (родитель меняет key).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { buildReadingProgram } from '../../src/core/buildProgram';
import { buildWordOffsets, readingFraction } from '../../src/core/progress';
import type { WordView } from '../../src/core/engine';
import { useReader } from '../../src/web/useReader';
import { Stage } from '../../src/web/components/Stage';
import { Chrome, WPM_STEP } from '../../src/web/components/Chrome';
import { SectionTabs, type TabKey } from '../../src/web/components/Drawers';
import { loadSettings, type Settings } from '../../src/web/store';
import type { PaletteKey } from '../../src/web/theme';
import { keyAction, type ReaderAction } from './keys';
import { openAdaptBridge } from './adapt-bridge';
import type { AdaptStart } from '../src/adapt-protocol';

// ── keyboard guards (mirror of Reader.tsx-private helpers, см. шапку) ────────

/** у КНОПКИ глушатся только Space/Enter — их кнопка активирует сама (I-2). */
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

// ── embedded-safe open (живая приёмка 2026-11-15) ─────────────────────────────
// window.open/<a target> в изолированном Орка-фрейме может блокироваться,
// поэтому клик по ссылке в табе «Ссылки» отдаётся владельцу полки (проп
// onOpenUrl): здесь — копировать url в буфер + короткий тост «скопировано».
// navigator.clipboard требует фокуса/https — fallback: скрытый textarea +
// execCommand('copy') (устарело, но живёт везде, где clipboard отказывает).
async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText !== undefined) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* clipboard недоступен (фокус/разрешения) — уходит в textarea */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

// ── Session: программа + движок + полный хром ───────────────────────────────

interface SessionProps {
  md: string;
  settings: Settings;
  onSettings(patch: Partial<Settings>): void;
  /** «в начало»: пересоздать сеанс чтения с нуля (родитель меняет key). */
  onGotoStart(): void;
  /** Сегмент режимов чтения — встаёт сразу под хедером (слот headerNote Chrome). */
  modeBar?: ReactNode;
  /**
   * приёмка 2026-11-14 C: controlled-открытость полки — состояние держит App
   * ВНЕ Session: «Заново» (run) и смена режима (mode) пересоздают сеанс
   * ключом, открытый таб («Контент/Главы/Ссылки») — остаётся.
   */
  drawerTab: TabKey;
  onDrawerTab(tab: TabKey): void;
  /**
   * embedded-safe open: клик по ссылке в табе «Ссылки» (в кадре окно
   * изолировано — <a target> блокируется) → копирование url + тост.
   */
  onOpenUrl(url: string): void;
}

function Session({ md, settings, onSettings, onGotoStart, modeBar, drawerTab, onDrawerTab, onOpenUrl }: SessionProps): ReactElement {
  const program = useMemo(
    () => buildReadingProgram(md, { boundary: settings.boundary }),
    [md, settings.boundary],
  );
  const seedRef = useRef<WordView | undefined>(undefined);
  const { snap, controls } = useReader(program, settings, seedRef.current);
  if (snap.view) seedRef.current = snap.view;

  const offsets = useMemo(() => buildWordOffsets(program), [program]);

  // слушатель перезаписывается каждый render — обработчики всегда свежие;
  // BUBBLE-фаза: capture-гарды Chrome (панель, drag) обязаны срабатывать раньше.
  useEffect(() => {
    const apply = (action: ReaderAction): void => {
      switch (action) {
        case 'toggle':
          // prototype-v6: «done» + Space = перечитать документ с нуля
          if (snap.state === 'done') onGotoStart();
          else controls.toggle();
          break;
        case 'stepFwd':
          controls.stepFwd();
          break;
        case 'stepBack':
          controls.stepBack();
          break;
        case 'wpmUp':
          controls.nudgeWpm(WPM_STEP);
          break;
        case 'wpmDown':
          controls.nudgeWpm(-WPM_STEP);
          break;
        case 'restartSection':
          controls.restartSection();
          break;
        case 'gotoStart':
          onGotoStart();
          break;
      }
    };
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.repeat || settingsPanelOpen() || isInteractiveTarget(ev.target, ev.key)) return;
      const action = keyAction(ev);
      if (action === null) return;
      ev.preventDefault(); // Space не должен скроллить кадр
      apply(action);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  return (
    <Chrome
      snap={snap}
      controls={controls}
      settings={settings}
      onSettings={onSettings}
      filename={program.meta.title || 'без имени'}
      progress={readingFraction(offsets, snap.view)}
      headerNote={modeBar}
      // fix-приёмка 2026-11-15 v5 (паритет с SPA Reader): открытая полка
      // резервирует низ вьюпорта в drag-капах Chrome
      shelfOpen={drawerTab !== null}
      // полка 1-в-тон SPA Reader.tsx: табы ПОСЛЕ футера (slot shelf Chrome);
      // приёмка 2026-11-14 B/C — таб «Главы» + controlled-открытость из App
      shelf={
        <SectionTabs
          program={program}
          statics={snap.statics ?? []}
          activeSection={snap.view?.sectionIdx ?? null}
          onJumpSection={controls.jumpToSection}
          tab={drawerTab}
          onTabChange={onDrawerTab}
          onOpenUrl={onOpenUrl}
        />
      }
    >
      <Stage snap={snap} settings={settings} onActivate={() => controls.toggle()} onRestart={onGotoStart} />
    </Chrome>
  );
}

// ── App: настройки + режимы чтения + «в начало» ──────────────────────────────

export interface AppProps {
  md: string;
  /**
   * Палитра-подсказка из темы Орки (light→C, dark→A), применяется только
   * пока пользователь НЕ выбирал палитру сам (sr.settings пустой) — main.tsx.
   */
  ambientPalette?: PaletteKey;
}

type ReadMode = 'original' | 'adapted';

type AdaptPhase =
  | { kind: 'idle' }
  | { kind: 'working'; jobId: string; done: number; total: number }
  | { kind: 'error'; text: string };

/** Человекочитаемые тексты ошибок (кнопка при них отжимается назад). */
function adaptErrorText(out: Extract<AdaptStart, { state: 'error' }>): string {
  switch (out.error) {
    case 'no_daemon':
      return 'ИИ-адаптация: демон не запущен — читайте как есть (sr поднимет его сам)';
    case 'no_llm_config':
      return 'ИИ-адаптация: gateway не настроен — читайте как есть';
    case 'daemon_unreachable':
      return 'ИИ-адаптация: демон не отвечает — читайте как есть';
    default:
      return `ИИ-адаптация недоступна: ${out.detail ?? 'ошибка демона'}`;
  }
}

function ModeBar({
  mode,
  phase,
  disabled,
  onPick,
}: {
  mode: ReadMode;
  phase: AdaptPhase;
  disabled: boolean;
  onPick(mode: ReadMode): void;
}): ReactElement {
  const working = phase.kind === 'working';
  return (
    <div className="mode-bar" role="group" aria-label="Режим чтения">
      <button
        type="button"
        data-testid="mode-original"
        className="mode-seg"
        data-active={mode === 'original'}
        disabled={working}
        onClick={() => onPick('original')}
      >
        Как есть
      </button>
      <button
        type="button"
        data-testid="mode-adapted"
        className="mode-seg"
        data-active={mode === 'adapted'}
        disabled={working || disabled}
        title={disabled ? 'worker плагина недоступен' : 'адаптировать текст ИИ через демон speed-read'}
        onClick={() => onPick('adapted')}
      >
        {working
          ? `ИИ адаптирует…${phase.total > 0 ? ` ${phase.done}/${phase.total}` : ''}`
          : '✨ Адаптировано'}
      </button>
      {phase.kind === 'error' ? (
        <span className="mode-error" data-testid="adapt-error" role="status">
          {phase.text}
        </span>
      ) : null}
    </div>
  );
}

export default function App({ md, ambientPalette }: AppProps): ReactElement {
  /*
   * Настройки — из общего с SPA хранилища (store.loadSettings: sr.settings.*,
   * любой битый вход → дефолты). Запись делает САМ Chrome (saveSettings при
   * патче панели/drag-хедера); здесь — только состояние-владелец.
   */
  const [settings, setSettings] = useState<Settings>(() => {
    const s = loadSettings();
    return ambientPalette === undefined ? s : { ...s, palette: ambientPalette };
  });
  const [run, setRun] = useState(0);
  /** приёмка 2026-11-14 C: открытая полка переживает «Заново» и смену режима */
  const [drawerTab, setDrawerTab] = useState<TabKey>(null);
  /** embedded-safe open (2026-11-15): текст короткого тоста «скопировано» */
  const [copyNote, setCopyNote] = useState<string | null>(null);
  const copyTimer = useRef(0);
  const onSettings = useCallback((patch: Partial<Settings>): void => {
    setSettings((prev) => ({ ...prev, ...patch }));
  }, []);

  // клик по ссылке в кадре: навигация блокируется изоляцией фрейма → копируем
  // url в буфер (clipboard → textarea-fallback) и показываем тост ~1.8s.
  const handleOpenUrl = useCallback((url: string): void => {
    void copyToClipboard(url).then((ok) => setCopyNote(ok ? 'скопировано' : 'не удалось скопировать'));
    window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopyNote(null), 1800);
  }, []);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  // ── двухрежимное чтение ────────────────────────────────────────────────────
  const bridge = useMemo(() => openAdaptBridge(), []);
  const [mode, setMode] = useState<ReadMode>('original');
  const [phase, setPhase] = useState<AdaptPhase>({ kind: 'idle' });
  const [adaptedMd, setAdaptedMd] = useState<string | null>(null);
  /** Job, за которым следит ЭТА панель: контент-ключ + jobId для фильтра событий. */
  const jobRef = useRef<{ content: string; jobId: string | null } | null>(null);
  const docRef = useRef(md);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const stateRef = useRef({ mode, adaptedMd });
  stateRef.current = { mode, adaptedMd };

  // Внешняя правка файла: адаптированный текст устарел — возврат «Как есть».
  // (render-фазовый сброс своего же состояния — React перезапустит рендер без
  // выхода наружу, тот же приём, что «derived state from props» в документации.)
  if (docRef.current !== md) {
    docRef.current = md;
    jobRef.current = null;
    setAdaptedMd(null);
    setMode('original');
    setPhase({ kind: 'idle' });
  }

  const applyResult = useCallback((out: AdaptStart, content: string): void => {
    if (out.state === 'ready') {
      jobRef.current = null;
      setAdaptedMd(out.content);
      setMode('adapted');
      setPhase({ kind: 'idle' });
    } else if (out.state === 'started') {
      // worker перезапускался под нами — job мог только стартовать: ждём события
      jobRef.current = { content, jobId: out.jobId };
      setPhase({ kind: 'working', jobId: out.jobId, done: out.done, total: out.total });
    } else {
      jobRef.current = null;
      setPhase({ kind: 'error', text: adaptErrorText(out) });
    }
  }, []);

  useEffect(() => {
    if (bridge === null) return;
    const offs = [
      bridge.onProgress((p) => {
        const job = jobRef.current;
        if (job === null || job.jobId !== p.jobId) return; // событие чужой вкладки/задачи
        setPhase({ kind: 'working', jobId: p.jobId, done: p.done, total: p.total });
      }),
      bridge.onReady((p) => {
        const job = jobRef.current;
        if (job === null || job.jobId !== p.jobId) return;
        void bridge
          .result(job.content)
          .then((out) => {
            if (jobRef.current === job) applyResult(out, job.content);
          })
          .catch(() => {
            if (jobRef.current !== job) return;
            jobRef.current = null;
            setPhase({ kind: 'error', text: 'ИИ-адаптация: не удалось забрать результат' });
          });
      }),
      bridge.onError((p) => {
        const job = jobRef.current;
        if (job === null || job.jobId !== p.jobId) return;
        jobRef.current = null;
        setPhase({ kind: 'error', text: `адаптация не удалась: ${p.detail}` });
      }),
    ];
    return () => offs.forEach((off) => off());
  }, [bridge, applyResult]);

  const pickMode = useCallback(
    (next: ReadMode): void => {
      if (next === 'original') {
        // мгновенный возврат: оригинал всегда в памяти (проп md)
        jobRef.current = null;
        setMode('original');
        setPhase({ kind: 'idle' });
        return;
      }
      const current = stateRef.current;
      if (phaseRef.current.kind === 'working') return; // job уже идёт (кнопка disabled — и всё же guard)
      if (current.adaptedMd !== null) {
        setMode('adapted');
        setPhase({ kind: 'idle' });
        return;
      }
      const content = docRef.current;
      if (bridge === null || content.trim() === '') return;
      const pending = { content, jobId: null };
      jobRef.current = pending;
      setPhase({ kind: 'working', jobId: '', done: 0, total: 0 });
      void bridge
        .start(content)
        .then((out) => {
          if (jobRef.current === pending) applyResult(out, content);
        })
        .catch(() => {
          if (jobRef.current !== pending) return;
          jobRef.current = null;
          setPhase({ kind: 'error', text: 'ИИ-адаптация: worker недоступен — читайте как есть' });
        });
    },
    [bridge, applyResult],
  );

  // режим участвует в key → пересоздание сеанса: program из нового текста,
  // seedRef обнулён, позиция сеанса сброшена (движок с нуля).
  const readingMd = mode === 'adapted' && adaptedMd !== null ? adaptedMd : md;
  return (
    <Session
      key={`${run}:${mode}`}
      md={readingMd}
      settings={settings}
      onSettings={onSettings}
      onGotoStart={() => setRun((n) => n + 1)}
      drawerTab={drawerTab}
      onDrawerTab={setDrawerTab}
      onOpenUrl={handleOpenUrl}
      modeBar={
        <>
          <ModeBar mode={mode} phase={phase} disabled={bridge === null} onPick={pickMode} />
          {/* embedded-safe open: отклик копирования — в headerNote-рядy (внутри
              .chrome → токены палитры достают; layout карточки не трогается —
              drawer — fixed sheet в portal на body (v4), вне DOM карточки */}
          {copyNote !== null && (
            <div className="copy-toast" data-testid="copy-toast" role="status">
              {copyNote}
            </div>
          )}
        </>
      }
    />
  );
}
