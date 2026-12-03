import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
} from 'react';
import { COUNTDOWN_MS, type Snapshot } from '../useReader.ts';
import type { Settings } from '../store.ts';

/**
 * Stage — RSVP-сцена (план 3.5 v2): рельсы .rail, тики .rtick, сетка
 * 1fr/auto/1fr (ORP-глиф заперт в центре — решение №1), секция-карточка с
 * countdown-полоской, static-карточка .tablecard (режим staticHalt), end-card.
 * Компонент ЧИСТЫЙ: рендер Snapshot + settings, движка и клавиатуры здесь нет
 * (Reader/task 11).
 *
 * Решения по brief (план 3.5 + приёмка 2026-11-12):
 *  - orpSplit(text, orp): центральный глиф — ОДИН code point (индекс приходит
 *    из события движка, ядро core/orpIndex считает его по настроенному правилу
 *    settings.orpRule — 'third' (Spritz 1/3, дефолт) | 'center', §11 п. 1);
 *    маппинг code point → строка через [...text].slice — на суррогатных парах
 *    строжче прототипа (w.slice() прототипа резал бы эмодзи пополам);
 *  - направляющие сцены — settings.stageGuides: rails | cross | off (§11 п. 14);
 *  - fit-политика решения №2: base = pw>420 ? min(64, 44+(pw−420)·0.06) : 44
 *    (stageBase), fs = max(fitFloor, min(base, base·fieldBudget/half)),
 *    half = max(букв слева, букв справа + ORP-глиф). Меток [n] в кадре больше
 *    нет (решение №6, ссылки — в табе «Ссылки»);
 *  - ширина сцены в SSR/jsdom = 0 → fallback 520, как `|| 520` в v6;
 *  - высота сцены — settings.stageHeight (решение №8), inline-стиль;
 *  - static html — dangerouslySetInnerHTML: строка УЖЕ санитизирована в
 *    core/buildProgram.staticHtml (spec §3 «sanitized HTML-string», C-1 final
 *    review): чужой клонированный README — основной сценарий инструмента,
 *    доверие только к тому, что строку произвёл наш core, а CSP — второй рубеж.
 *  - countdown-полоска: duration = prop countdownMs (хук даёт 3000);
 *    prefers-reduced-motion — полоска не анимируется (CSS-media), авто-таймер
 *    не взводит ХУК (awaitingSection.countdown=false → полоски нет вовсе).
 */

// ── pure helpers (exported for tests) ──────────────────────────────────────

const LETTER = /[\p{L}\p{N}]/u;

/** сплит по ORP-индексу (индекс в code points, см. core/orp.ts) */
export function orpSplit(text: string, orp: number): { b: string; o: string; a: string } {
  const chars = [...text];
  // как в прототипе: в слове нет букв/цифр («—», «…») — весь токен в .wo
  if (!chars.some((c) => LETTER.test(c))) return { b: '', o: text, a: '' };
  return {
    b: chars.slice(0, orp).join(''),
    o: chars[orp] ?? '',
    a: chars.slice(orp + 1).join(''),
  };
}

/** базовый кегль сцены (решение №2): 44 до 420px ширины, +0.06/px, потолок 64 */
export const FIT_BASE = 44;
export const FIT_BASE_MAX = 64;
/** фолбэк ширины сцены (jsdom/до-layout clientWidth=0), как `|| 520` в v6 */
export const FIT_FALLBACK_W = 520;

export function stageBase(widthPx: number): number {
  const W = widthPx || FIT_FALLBACK_W;
  return W > 420 ? Math.min(FIT_BASE_MAX, Math.round(FIT_BASE + (W - 420) * 0.06)) : FIT_BASE;
}

/**
 * Кегль по бюджету поля (решение №2): half — максимум из букв левого хвоста и
 * правого хвоста + ORP-глиф; fs = max(floor, min(base, base·budget/half)).
 */
export function fitFs(base: number, half: number, budget: number, floor: number): number {
  return Math.max(floor, Math.min(base, Math.floor((base * budget) / Math.max(half, 1))));
}

// ── component ──────────────────────────────────────────────────────────────

export interface StageProps {
  snap: Snapshot;
  settings: Settings;
  /** длительность авто-continue границы (хук: COUNTDOWN_MS); для полоски */
  countdownMs?: number;
  /** клик по сцене = toggle (prototype: stage.onclick) */
  onActivate?: () => void;
  /** end-card «заново»: кнопка на экране прочитанного документа (решение №7) */
  onRestart?: () => void;
}

/** CSS сцены — правила prototype-v6 (цвета через --bg..--amber, theme.ts);
 *  высота сцены — inline из settings.stageHeight (план 3.5, решение №8). */
const STAGE_CSS = `
.stage{position:relative;cursor:pointer;display:flex;align-items:center;justify-content:center}
.rail{position:absolute;top:20%;height:60%;width:1px;background:var(--line)}
.rail.l{left:10%}.rail.r{right:10%}
.rtick{position:absolute;top:50%;width:12px;height:2px;background:var(--orp);opacity:.55;transform:translateY(-50%);border-radius:1px}
.rtick.l{left:calc(10% - 6px)}.rtick.r{right:calc(10% - 6px)}
/* §11 п. 14 (приёмка 2026-11-12): контейнер направляющих — абсолютный слой z-index:0.
   display:contents (как было) НЕ создаёт бокс: z-index к нему неприменим, и
   позиционированные оси рисовались ПО верх статичного текста (находка с
   live-скриншота: крест «съедал» глифы). inset:0 по .stage (position:relative) —
   геометрия абсолютно позиционированных детей не меняется; word-grid — слой
   z-index:1 (position:relative), буквы поверх визира. */
.guides{position:absolute;inset:0;z-index:0}
/* 'cross' — перекрестие: оси 1px --line + короткие янтарные палочки --amber
   строго над/под ORP-зоной (визир в центре сцены, gap 30px от центра) */
.cxv{position:absolute;left:50%;top:6%;bottom:6%;width:1px;margin-left:-.5px;background:var(--line)}
.cxh{position:absolute;top:50%;left:6%;right:6%;height:1px;margin-top:-.5px;background:var(--line)}
.cxt{position:absolute;left:50%;width:2px;height:14px;margin-left:-1px;background:var(--amber);border-radius:1px}
.cxt.up{bottom:calc(50% + 30px)}
.cxt.dn{top:calc(50% + 30px)}
.wgrid{display:grid;grid-template-columns:1fr auto 1fr;align-items:center;width:min(96%,860px);position:relative;z-index:1}
.wb,.wa,.wo{font:700 var(--fs,44px)/1.1 'IBM Plex Mono',ui-monospace,monospace;letter-spacing:-.02em;white-space:pre;min-width:0}
.wb,.wa{overflow:hidden}
.wb{text-align:right}
.wo{color:var(--orp);position:relative}
.wo::after{content:'';position:absolute;left:50%;transform:translateX(-50%);bottom:4px;width:24px;height:4px;border-radius:2px;background:var(--orp);opacity:.5}
/* решение владельца 2026-11-15: в cross-направляющих вертикальная ось визиря —
   уже якорь, underline дублирует сигнал; в rails/off underline остаётся.
   Цвет/выделенность глифа (--orp) не меняется ни в одном режиме. */
.wo.noul::after{display:none}
.wa{text-align:left}
.card{grid-column:1/4;text-align:center;font-family:'Golos Text',system-ui,sans-serif}
.card .k{font-size:12px;color:var(--dim);margin-bottom:8px}
.card .t{font-size:21px;color:var(--amber)}
.card .n{font-size:11px;color:var(--dim);margin-top:12px}
.card .again{margin-top:10px;border:1px solid var(--line);background:var(--panel);color:var(--text);border-radius:10px;padding:6px 16px;font:600 12.5px 'Golos Text',system-ui,sans-serif;cursor:pointer}
.card .again:hover{border-color:var(--text)}
.cd{margin:12px auto 0;height:3px;width:130px;background:var(--line);border-radius:2px;overflow:hidden}
.cd i{display:block;height:100%;width:100%;background:var(--prog);transform-origin:left;transition:transform 3s linear}
.tablecard{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:10px 14px;font-size:12.5px;text-align:left;display:inline-block}
.tablecard table{border-collapse:collapse}
.tablecard th,.tablecard td{border:1px solid var(--line);padding:4px 10px;text-align:left}
.tablecard th{color:var(--dim);font-weight:600;font-size:11px}
@media (prefers-reduced-motion: reduce){.cd i{transition:none}}
`;

export function Stage({
  snap,
  settings,
  countdownMs = COUNTDOWN_MS,
  onActivate,
  onRestart,
}: StageProps): ReactElement {
  // ширина сцены для fitFs: measured clientWidth (0 в jsdom → fallback в fitFs).
  // Находка ревью 3.5 №4 (MINOR): window.resize не срабатывает при перетягивании
  // границы Orca-сплита (элемент меняет размер без resize окна) — источник истины
  // ResizeObserver на самой сцене; env без RO (jsdom) — прежний resize-резерв.
  const stageRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const measure = (): void => setWidth(stageRef.current?.clientWidth ?? 0);
    measure();
    const el = stageRef.current;
    if (el !== null && typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);

  const countdown = snap.awaitingSection?.countdown === true;
  // паттерн прототипа: rAF-«следующий кадр» до scaleX(0) — иначе transition
  // не стартует. setTimeout(0) эквивалентен и детерминирован под fake timers.
  const [collapse, setCollapse] = useState(false);
  useEffect(() => {
    if (!countdown) {
      setCollapse(false); // следующий boundary-карточка — снова с полного масштаба
      return;
    }
    const id = setTimeout(() => setCollapse(true), 0);
    return () => clearTimeout(id);
  }, [countdown]);

  let gridStyle: CSSProperties | undefined;
  let body: ReactElement;

  // cross → ORP-глиф без подчёркивания (см. CSS .wo.noul)
  const orpClass = settings.stageGuides === 'cross' ? 'wo noul' : 'wo';

  if (snap.finished) {
    // решение №7: экран «Источники» упразднён (ссылки — в табе «Ссылки»)
    body = (
      <div className="card">
        <div className="k">✓ документ прочитан</div>
        <div className="t">{snap.wpm} wpm</div>
        <div className="n">␣ — заново</div>
        {onRestart !== undefined && (
          <div>
            <button
              className="again"
              data-testid="endcard-restart"
              onClick={(e) => {
                e.stopPropagation();
                onRestart();
              }}
            >
              Заново
            </button>
          </div>
        )}
      </div>
    );
  } else if (snap.awaitingSection) {
    body = (
      <div className="card">
        <div className="k">
          {countdown
            ? `раздел · ␣ раньше · авто ${Math.round(countdownMs / 1000)} с`
            : 'раздел · ␣ — дальше'}
        </div>
        <div className="t">{snap.section.heading ?? '—'}</div>
        {countdown && (
          <div className="cd">
            <i
              style={{
                transitionDuration: `${countdownMs}ms`,
                transform: collapse ? 'scaleX(0)' : 'scaleX(1)',
              }}
            />
          </div>
        )}
      </div>
    );
  } else if (snap.awaitingStatic !== undefined) {
    body = (
      <div className="card">
        <div
          className="tablecard"
          // sanitized html: статика построена core/buildProgram.staticHtml
          // через hast-util-sanitize (spec §3, C-1) — CSP на сервере второй рубеж
          dangerouslySetInnerHTML={{ __html: snap.awaitingStatic }}
        />
        <div className="n">␣ — дальше (без таймера)</div>
      </div>
    );
  } else if (snap.ghost) {
    // решение №7: реверс ← через пропущенную статику — «призрачный» кадр.
    // Временный: следующий контроль (→/←/␣/клик) снимает его в хуке; snapshot.view
    // остаётся словом — позицией прогресса мираж НЕ является.
    body = (
      <div className="card">
        <div className="k">пропущено при чтении</div>
        <div className="t">
          ↦ {snap.ghost.label === 'table' ? 'таблица' : 'код'} — в табе «Контент»
        </div>
        <div className="n">→ продолжить · ← ещё назад</div>
      </div>
    );
  } else if (snap.word) {
    // решение №2: кегль из бюджета поля; half — левый хвост против правого + ORP
    const { b, o, a } = orpSplit(snap.word.text, snap.word.orp);
    const half = Math.max([...b].length, [...a].length + (o ? 1 : 0));
    const fs = fitFs(
      stageBase(width),
      half,
      settings.fieldBudget,
      settings.fitFloor,
    );
    gridStyle = { '--fs': `${fs}px` } as CSSProperties;
    body = (
      <>
        <div className="wb">{b}</div>
        <div className={orpClass}>{o}</div>
        <div className="wa">{a}</div>
      </>
    );
  } else {
    body = (
      <div className="card">
        <div className="k">speed-read</div>
        <div className="t">Нажмите Space или ▶</div>
        <div className="n">ORP не уезжает · длинное слово само ужимается · ␣ скипает таймер раздела</div>
      </div>
    );
  }

  // §11 п. 14 (приёмка 2026-11-12): направляющие сцены — настройка stageGuides.
  // rails — прежний вид (две вертикали + янтарные тики на линии фиксации),
  // cross — перекрестие с янтарными палочками у ORP-зоны, off — ничего (узла нет).
  const guides =
    settings.stageGuides === 'rails' ? (
      <div className="guides" data-testid="guides">
        <div className="rail l" />
        <div className="rail r" />
        <div className="rtick l" />
        <div className="rtick r" />
      </div>
    ) : settings.stageGuides === 'cross' ? (
      <div className="guides" data-testid="guides">
        <div className="cxv" />
        <div className="cxh" />
        <div className="cxt up" />
        <div className="cxt dn" />
      </div>
    ) : null;

  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: STAGE_CSS }} />
      <div
        className="stage"
        ref={stageRef}
        style={{ height: settings.stageHeight }}
        onClick={onActivate}
      >
        {guides}
        <div className="wgrid" style={gridStyle}>
          {body}
        </div>
      </div>
    </>
  );
}
