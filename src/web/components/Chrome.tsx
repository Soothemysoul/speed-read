import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { SETTINGS_PANEL_CSS } from './settings-panel-style.ts';
import { createPortal } from 'react-dom';
import { clampWpm } from '../../core/engine.ts';
import type { BoundaryMode } from '../../core/types.ts';
import { fetchAdaptModels, setAdaptModel, type AdaptProfile } from '../api.ts';
import { prefersReducedMotion } from '../reduced-motion.ts';
import {
  FIELD_BUDGET_MAX,
  FIELD_BUDGET_MIN,
  FIT_FLOOR_MAX,
  FIT_FLOOR_MIN,
  MAX_WPM,
  MIN_WPM,
  PANEL_WIDTH_MAX,
  PANEL_WIDTH_MIN,
  PRESET_NAME_MAX,
  STAGE_HEIGHT_MAX,
  STAGE_HEIGHT_MIN,
  UI_SCALE_MAX,
  UI_SCALE_MIN,
  PAUSE_SCALE_MAX,
  PAUSE_SCALE_MIN,
  clampPanelWidth,
  clampPauseScale,
  clampStageHeight,
  clampUiScale,
  clampCardOffset,
  loadSettings,
  saveSettings,
  type ScreenPreset,
  type Settings,
  type StageGuides,
} from '../store.ts';
import { PALETTES, applyPalette, type PaletteKey } from '../theme.ts';
import { DRAWER_MIN_HEIGHT } from './Drawers.tsx';
import type { ReaderControls, Snapshot } from '../useReader.ts';

/**
 * Chrome — хедер, подвал с иконками и панель настроек (task 10).
 *
 * Дизайн-истина — docs/design/prototype-v6.html: классы .app/.hd/.sec/.ft/.pb/
 * .ctl/.hints/.iconbtn/.wpmbox/.speedbtns/.chip и их правила перенесены в
 * CHROME_CSS ПОДСТРОЧНО (Chrome.test.tsx вырезает блоки из макета и сверяет),
 * иконки — те же инлайновые <path d="…"> из макета, title-ы кнопок тоже.
 *
 * Разделение ответственности:
 *  - Chrome НИЧЕГО не знает о движке: только Snapshot (что рисовать) +
 *    ReaderControls (кнопки ⇒ controls.*) + settings/onSettings;
 *  - ± скорость — ЛАЙВ-скорость движка (controls.nudgeWpm(±25): относительная
 *    дельта, движок клампит clampWpm). Она НЕ пишет settings.wpm — «дефолт»
 *    хранит панель настроек, а task 11 синхронизирует effective wpm с
 *    progress.wpm;
 *  - персистентность — ИСКЛЮЧИТЕЛЬНО store.saveSettings (прямого localStorage
 *    в компоненте нет), и запись мержит в store ЛИШЬ ОТРЕДАКТИРОВАННОЕ поле
 *    ({...loadSettings(), ...patch}): props-настройки сеанса в дефолты не
 *    уезжают. Иначе разовое ?wpm= из ссылки CLI (spec §2.1) превращалось бы в
 *    пользовательский дефолт от любого клика по панели (review task-1112 I-2);
 *  - onSettings получает УЖЕ КЛАМПНУТЫЙ патч (wpm через core clampWpm), чтобы
 *    владелец state не разошёлся со store;
 *  - палитра применяется сразу (applyPalette ⇒ CSS-переменные на
 *    documentElement) и при ВНЕШНЕЙ смене settings.palette (см. эффект).
 *
 * ЗАЦЕПКИ ДЛЯ TASK 11 (Reader):
 *  - root-div имеет data-panel-open="true" (пока панель открыта) и
 *    data-state={snap.state}; глобальный keydown обязан игнорировать события,
 *    когда панель открыта (или когда target — input/select/textarea);
 *  - сверх этого Chrome сам НЕ пускает Space/стрелки из контролов панели выше
 *    (capture-слушатель на WINDOW + stopPropagation): глобальный обработчик
 *    Reader обязан висеть в BUBBLE-фазе (capture на window обойдёт гард);
 *  - смена settings.boundary меняет РАЗМЕТКУ программы → program-объект
 *    перестаёт быть тем же → useReader пересоздаст движок (контракт
 *    «program identity»). Позицию это НЕ обнуляет: структура программы от
 *    boundary не зависит (заголовок всегда даёт секцию, boundary лишь флажит
 *    «останавливаться»), так что Reader пересаживает движок на последнее
 *    показанное слово (task-1112 fix r1, review I-3).
 */

/** шаг кнопок −/+ и шаг слайдера (prototype: wpm±25, slider step 25) */
export const WPM_STEP = 25;
/** polish task 6 (§4 «индикатор wpm мигает»): длительность flash-вспышки бейджа */
export const WPM_FLASH_MS = 240;
export const PALETTE_ORDER: PaletteKey[] = ['A', 'B', 'C', 'D', 'E', 'F'];
/** подписи чипов — строки из prototype-v6 (.bar) */
export const PALETTE_NAMES: Record<PaletteKey, string> = {
  A: 'A Instrument',
  B: 'B Blueprint',
  C: 'C Paper',
  D: 'D Concrete',
  E: 'E Sepia',
  F: 'F Deep Space',
};
export const BOUNDARY_OPTIONS: { value: BoundaryMode; label: string }[] = [
  { value: 'h1', label: 'H1' },
  { value: 'h1h2', label: 'H1 + H2' },
  { value: 'all', label: 'Все заголовки' },
  { value: 'off', label: 'Выкл' },
];
/** §11 п. 14 (приёмка 2026-11-12): направляющие сцены, дефолт — рельсы */
export const STAGE_GUIDE_OPTIONS: { value: StageGuides; label: string }[] = [
  { value: 'rails', label: 'рельсы' },
  { value: 'cross', label: 'перекрестие' },
  { value: 'off', label: 'выкл' },
];

/**
 * приёмка 2026-11-13: «×1.25» — до двух значащих десятичных, хвостовые нули
 * убираются (1 → «×1», 1.5 → «×1.5», 0.65 → «×0.65»).
 */
export function formatScale(v: number): string {
  return `×${Number(v.toFixed(2))}`;
}

/**
 * приёмка 2026-11-13: композиция списка пресетов — то же имя ПЕРЕЗАПИСЫВАЕТ
 * элемент на месте (порядок не скачет), новое имя — в конец. Чистый: вход не
 * мутируется (React-контракт for settings.presets).
 */
export function upsertPreset(list: readonly ScreenPreset[], preset: ScreenPreset): ScreenPreset[] {
  const i = list.findIndex((p) => p.name === preset.name);
  if (i === -1) return [...list, preset];
  return list.map((p, j) => (j === i ? preset : p));
}

/** path-и инлайновых SVG — дословно из prototype-v6.html (пиннит тест) */
export const ICONS = {
  minus: 'M19 13H5v-2h14v2z',
  plus: 'M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z',
  gear: 'M19.4 13a7.6 7.6 0 0 0 .1-1 7.6 7.6 0 0 0-.1-1l2.1-1.6a1 1 0 0 0 .2-1.3l-2-3.5a1 1 0 0 0-1.2-.4l-2.5 1a7.5 7.5 0 0 0-1.7-1L13.9 1.5a1 1 0 0 0-1-.8h-4a1 1 0 0 0-1 .8L7.5 4.2a7.5 7.5 0 0 0-1.7 1l-2.5-1a1 1 0 0 0-1.2.4l-2 3.5a1 1 0 0 0 .2 1.3L4 11a7.6 7.6 0 0 0 0 2l-3.7 1.6a1 1 0 0 0-.2 1.3l2 3.5c.3.4.8.6 1.2.4l2.5-1a7.5 7.5 0 0 0 1.7 1l.4 2.7c.1.5.5.8 1 .8h4c.5 0 .9-.3 1-.8l.4-2.7a7.5 7.5 0 0 0 1.7-1l2.5 1c.5.2 1 0 1.2-.4l2-3.5a1 1 0 0 0-.2-1.3L19.4 13ZM12 15.5A3.5 3.5 0 1 1 12 8.5a3.5 3.5 0 0 1 0 7Z',
  play: 'M8 5v14l11-7z',
  pause: 'M6 5h4v14H6zM14 5h4v14h-4z',
  restart: 'M12 5V1L7 6l5 5V7a6 6 0 1 1-6 6H4a8 8 0 1 0 8-8Z',
  next: 'M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z',
} as const;

/**
 * Имя файла для хедера: basename пути (Windows- и POSIX-разделители),
 * диск сам по себе («C:\») — не имя.
 */
export function fileLabel(p: string): string {
  const parts = p.split(/[\\/]/).filter((s) => s !== '' && !/^[A-Za-z]:$/.test(s));
  return parts.at(-1) ?? 'документ';
}

/**
 * Правила из prototype-v6 (дизайн-истина) + обвязка панели — токены --bg..--amber.
 * Отклонения от макета и их причины:
 *  - .app — ширина min(92vw,900px) (приёмка: панель растёт с вьюпортом);
 *    overflow:visible + position:relative (fix-приёмка 2026-11-15 v3, оставлено
 *    в v4): drawer больше НЕ ребёнок карточки (fixed sheet в portal — Drawers.tsx),
 *    но правила безвредны и пинны design-truth тестом; скругление углов держат
 *    первые/последние дети (.app>.hd / .app>.tabs — там же, где и комментарий);
 *  - .chrome — вертикальное центрирование карточки (fix-приёмка) с guard от
 *    flex-ловушки «center-overflow» (живая приёмка 2026-11-13, низкий таб
 *    редактора): вертикаль здесь — главная ось flex column, поэтому правим
 *    justify-content, а не align-items (тот остаётся center: ширина карточки
 *    ограничена min(92vw,var(--appw)), горизонтального overflow нет). Дубликат
 *    `justify-content:safe center` — Chromium при контенте выше контейнера
 *    прижимает карточку к его началу: верх .hd (кнопки ±/⚙ и ручка drag)
 *    доступен, скролл страницы доходит до верха; движки без поддержки ключевого
 *    слова игнорируют вторую декларацию и остаются на center (там min-height +
 *    auto-растущий контейнер по истории даёт тот же результат);
 *  - .chrome min-height = 100vh минус CSS-переменная --chrome-min-offset:
 *    фолбэк 70px = body-паддинги SPA PAGE_SHELL_CSS (20px сверху + 50px снизу).
 *    В редакторском кадре (plugin-orca/editor) body без паддингов — там
 *    editor.css переопределяет --chrome-min-offset: 24px (стартовый отступ от
 *    верха таба); магическая 70px в самой константе больше не живёт;
 *  - .track — трек прогресса вынут из .ft и стоит над полкой табов
 *    (fix-приёмка: сцена → трек → контролы → полка внизу);
 *  - .hd — ручка вертикального перетаскивания карточки (cursor:grab;
 *    touch-action:none — чтобы тач-свайп по хедеру не скроллил страницу).
 */
export const CHROME_CSS = `
.app{width:min(92vw,var(--appw,900px));background:var(--bg);color:var(--text);border-radius:16px;overflow:visible;position:relative;box-shadow:0 24px 70px rgb(0 0 0/.55);border:1px solid #1f2630}
/* (v3-наследие, оставлено в v4): .app НЕ clip'ит содержимое (overflow:visible),
   position:relative — ценим как якорь будущих absolutely-детей; drawer из v3
   (absolute top:100%) в v4 уехал в portal fixed-sheet (Drawers.tsx) и этих
   правил не касается. Скругление 16px, которое держал clip, живёт на первого/
   последнего in-flow детей: .hd — верх, полка .tabs (всегда последний ряд) — низ;
   визуально тот же результат (их panel-фоны перекрывают углы .app) */
.app>.hd{border-radius:16px 16px 0 0}
.app>.tabs{border-radius:0 0 16px 16px}
.hd{display:flex;justify-content:space-between;align-items:center;background:var(--panel);padding:8px 12px;font-size:11px;color:var(--dim);border-bottom:1px solid var(--line)}
.hd{cursor:grab;touch-action:none}
.chrome.dragging .hd{cursor:grabbing}
.hd .f{font-weight:600;color:var(--text);font-size:11.5px}
.iconbtn{width:30px;height:30px;border-radius:8px;border:1px solid transparent;background:transparent;color:var(--dim);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;transition:.12s}
.iconbtn:hover{background:var(--line);color:var(--text)}
.iconbtn:active{transform:scale(.94)}
.iconbtn svg{width:16px;height:16px;fill:currentColor}
.speedbtns{display:flex;gap:2px}
.hints{display:flex;gap:2px}
.sec{padding:8px 14px;font-size:11.5px;color:var(--amber);background:color-mix(in srgb,var(--panel) 60%,transparent);border-bottom:1px dashed var(--line);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ft{background:var(--panel);border-top:1px solid var(--line);padding:9px 12px 11px}
.pb{height:3px;background:var(--line);border-radius:2px;overflow:hidden}
.pb i{display:block;height:100%;width:0;background:var(--prog);transition:width .1s linear;border-radius:2px}
.ctl{display:flex;justify-content:space-between;align-items:center;margin-top:6px}
.wpmbox{font:700 15px 'IBM Plex Mono';color:var(--prog)}
.wpmbox small{font:500 9px 'IBM Plex Mono';color:var(--dim);letter-spacing:.12em}
/* polish task 6 (§4): flash бейджа при смене wpm; reduced-motion — без анимации
   (гард и в JS: класс не навешивается, CSS-правило — вторая линия защиты) */
@keyframes wpm-flash{from{opacity:.25;transform:scale(1.18)}to{opacity:1;transform:scale(1)}}
.wpmbox.flash{animation:wpm-flash ${WPM_FLASH_MS}ms ease-out}
@media (prefers-reduced-motion: reduce){.wpmbox.flash{animation:none}}
.chip{border:1px solid #2a3140;background:#12151c;color:#aab6c2;border-radius:16px;padding:5px 12px;font:inherit;font-size:12px;cursor:pointer}
.chip.on{border-color:#eef2f6;background:#eef2f6;color:#12151c;font-weight:600}
input[type=range]{width:150px;accent-color:#7fd1ae}
/* приёмка 2026-11-13: safe center — высокая карточка не отрезает .hd (drag-ручка);
   2-я декларация — страховка для движков без ключевому: неподдерживающие игнорят её
   и остаются на center выше. min-height: --chrome-min-offset — дефолт 70px = SPA
   body-паддинги (PAGE_SHELL_CSS 20+50); редакторский кадр переопределяет в editor.css */
.chrome{display:flex;flex-direction:column;align-items:center;justify-content:center;justify-content:safe center;gap:14px;min-height:calc(100vh - var(--chrome-min-offset,70px))}
/* трек прогресса: над полкой табов (fix-приёмка), сам по себе — хром сцены */
.track{padding:8px 12px;background:var(--bg)}
/* приёмка 2026-11-12: полка «Контент/Ссылки» — самый нижний ряд, ПОД футером
   плеера; отступ над её border-top-разделителем (он в .tabs, Reader) читает её
   как «нижний ящик», а не часть контролов */
.app>.tabs{margin-top:10px}
${SETTINGS_PANEL_CSS}
/* — план 3.5 T5 «театр» (решение №9): на время воспроизведения хром тонет,
   hover будит конкретный блок; жёлтая кромка табов гаснет; wpm-счётчик —
   динамическая метрика — скрыт, но fixed-слот (min-width) держит макет.
   drawer с содержимым НЕ тонем: это пользовательский контент, только кромка.
   Класс .theater на.root Chrome рисует Reader-слой (.tabs/.drawer/.tab) —
   селекторы глобальные, поэтому правила живут здесь. — */
/* приёмка задачи 9: .sec (строка текущего заголовка) и .pb (трек прогресса) —
   тоже хром, тонут вместе с hd/ctl. hover будит (обычная хром-строка под
   мышью); focus-within к ним НЕ добавляем: внутри .sec/.pb нет фокусируемых
   детей, будить нечему — клавиатурный таб будит hd/ctl/tabs/settings-panel,
   где контролы реально живут.
   находка дог-ревью (диф 0dd91c4..31a4340 №1): «theater» + селектор класса
   .sec без тега затемнял и span.sec — метку секции в пункте таба «Контент»
   (Reader: .content-item), а drawer намеренно не тонет. Тонем только div.sec —
   хром-строку текущего заголовка (Chrome: <div className="sec">);
   span-метку не трогаем.
   находка приёмки плана 4: баннер headerNote (.adapt-note — «⚙ текст пересказан
   ИИ») не тонул и кричал янтарной кромкой во время чтения; добавлен в то же
   семейство. В отличие от .sec/.pb, focus-within НУЖЕН: внутри баннера
   кликабельная кнопка «оригинал» — без wake она стала бы невидимой мишенью. */
.theater .hd,.theater div.sec,.theater .pb,.theater .ctl,.theater .tabs,.theater .settings-panel,.theater .adapt-note{opacity:.32;filter:saturate(.4);transition:.35s}
.theater .hd:hover,.theater div.sec:hover,.theater .pb:hover,.theater .ctl:hover,.theater .tabs:hover,.theater .settings-panel:hover,.theater .adapt-note:hover{opacity:1;filter:saturate(1)}
/* находка ревью 3.5 №5: клавиатурный таб — не мышь, focus-within будит те же блоки */
.theater .hd:focus-within,.theater .ctl:focus-within,.theater .tabs:focus-within,.theater .settings-panel:focus-within,.theater .adapt-note:focus-within{opacity:1;filter:saturate(1)}
.theater .tab.open{border-color:var(--line)}
.theater .drawer{border-bottom-color:var(--line)}
.wpmbox{min-width:76px}
.theater .wpmbox{visibility:hidden}
@media (prefers-reduced-motion: reduce){.theater .hd,.theater div.sec,.theater .pb,.theater .ctl,.theater .tabs,.theater .settings-panel,.theater .adapt-note{transition:none}}
`;

/** клавиши, которые панель не отдаёт наверх (глобальные хоткеи Reader) */
const PANEL_KEYS = new Set([' ', 'Spacebar', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);

// ── Геометрия drag'а (инварианты вместо эвристики) ──────────────────────────

/** верхняя граница: cardTop ≥ HEADER_TOP_MIN (карточка не припечатана к краю) */
export const HEADER_TOP_MIN = 4;
/** нижняя граница: cardBottom ≤ vh − SHELF_BOTTOM_MARGIN (полка «Контент/Главы/
 * Ссылки» с бейджами и drawer-табами обязана оставаться на экране — живой
 * приёмка 2026-11-15 (v2): v1 держал на экране только хедер, карточку можно
 * было опустить так, что полка уходила за низ → drawer не открыть) */
export const SHELF_BOTTOM_MARGIN = 12;
/**
 * Нижняя граница ПРИ ОТКРЫТОЙ полке (fix-приёмка 2026-11-15 v5, живая приёмка
 * со скрин): drawer-панель стартует от rect(.tabs).bottom + 6 и не клампится
 * вверх (иначе накрывала табы — закрыть/переключить полку было нельзя), значит
 * резерв для неё обеспечивает drag: cardBottom ≤ vh − (DRAWER_MIN_HEIGHT + 6)
 * = vh − 146: панель всегда получает ≥140px, табы — кликабельны.
 */
export const SHELF_OPEN_BOTTOM_MARGIN = DRAWER_MIN_HEIGHT + 6;

/** Все величины — «внешние» (post-zoom) px, кроме zoom; offset на входе/выходе — ЛОКАЛЬНЫЕ px. */
export interface DragGeometry {
  /** высота контейнера .chrome (rect) */
  containerH: number;
  /** высота карточки .app (rect) */
  cardH: number;
  /** uiScale — inline zoom корня Chrome */
  zoom: number;
  /** window.innerHeight */
  vh: number;
}

/**
 * Единый страж визуального offset карточки (инвариант v2, живые приёмки
 * 2026-11-15): карточку нельзя увести ни вверх, ни вниз «без ручки» —
 * ОБА якоря (хедер-drag и нижняя полка с drawer-табами) видимы, когда это
 * физически возможно (cardH ≤ vh − HEADER_TOP_MIN − SHELF_BOTTOM_MARGIN).
 * Скролл страницы отключён (v4), хедер = drag-ручка, drawer прилипает к низу
 * карточки — выпуск любого из двух краёв за вьюпорт ломает управление.
 *
 *   cardTop(off)    = (containerH − cardH)/2 + off·zoom      (визуально, от
 *   cardBottom(off) =  cardTop(off) + cardH                   верха вьюпорта)
 *   (rect-высоты — уже внешние px, zoom в них учтён; только offset локальный.)
 *
 * 1) живой free-кламп: |off| ≤ max(60, free/zoom), free = max(0, base) —
 *    прежнее место относительно контейнера;
 * 2) ЖЁСТКИЕ капы якорей: off ∈ [offMin, offMax],
 *    offMin = (HEADER_TOP_MIN − base)/zoom        (cardTop ≥ 4),
 *    offMax = (vh − BOTTOM_MARGIN − base − cardH)/zoom (cardBottom ≤ vh−12,
 *    а при ОТКРЫТОЙ полке (shelfOpen, fix v5) — vh − 146: низ резервируется
 *    drawer-панели, panel top = tabs.bottom+6 без клампы и не накрывает табы);
 *    free-лимит — лишь ДОПОЛНИТЕЛЬНОЕ сужение, не шире капов v2;
 * 3) приоритет НИЗУ: если пересечение пусто (карточка физически не влезает,
 *    cardH > vh − 16) — выигрывает offMax (полка у нижнего края, хедер может
 *    уйти за верх). Upside-down-клип спасает dblclick-рескейв по любой
 *    свободной точке карточки (см. onChromeDblClick): store чинится в 0,
 *    при следующем увеличении окна карточка центрируется.
 *
 * Возвращает целое (store-контракт) КЛИПНУТОЕ значение, которое используют
 * ОДНОВРЕМЕННО: transform, старт drag и запись в store на pointerup — поэтому
 * «мёртвой зоны» (несовпадения видимой и хранимой позиции) не существует, а
 * невалидный хранимый offset (записан при другом uiScale/пресете или до
 * введения лимитов) самоизлечивается первым же drag'ом.
 *
 * geom === null (layout не измерен: jsdom, до первого paint) → только жёсткий
 * store-потолок clampCardOffset(±CARD_OFFSET_MAX) — sanity-рубеж.
 */
export function computeVisualOffset(stored: number, geom: DragGeometry | null, shelfOpen = false): number {
  if (geom === null || !Number.isFinite(stored)) return clampCardOffset(stored);
  const { containerH, cardH, zoom, vh } = geom;
  if (!(containerH > 0) || !(cardH > 0) || !(vh > 0) || !(zoom > 0)) return clampCardOffset(stored);
  const base = (containerH - cardH) / 2; // cardTop при нулевом offset
  const live = Math.max(60, Math.max(0, base) / zoom);
  const offMin = (HEADER_TOP_MIN - base) / zoom;
  const offMax = (vh - (shelfOpen ? SHELF_OPEN_BOTTOM_MARGIN : SHELF_BOTTOM_MARGIN) - base - cardH) / zoom;
  const v = Math.min(live, Math.max(-live, stored));
  // offMax — последнее действие: при пустом пересечении (offMin > offMax, карточка
  // не влезает) кап снизу побеждает всегда — приоритет полке с drawer-табами.
  return clampCardOffset(Math.min(offMax, Math.max(offMin, v)));
}

function Icon({ path, testId }: { path: string; testId?: string }): ReactElement {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" data-testid={testId}>
      <path d={path} />
    </svg>
  );
}

// ── SettingsPanel ──────────────────────────────────────────────────────────

/**
 * Секция панели ⚙ «Модель ИИ-адаптации» v2 (данные — из браузера, GET/POST
 * сами; проп SettingsPanel НЕ расширяем: состояние живёт в локальном state).
 *  - GET /api/adapt/models при первом открытии панели: «⏳…» на загрузке;
 *  - 503 no_llm_config → строка-подсказка «gateway не настроен», селекты скрыты;
 *  - селект профиля (profiles.length > 1) — выбор ПРОФИЛЯ ДЛЯ ПРАВКИ модели:
 *    серверный POST /api/adapt/model пишет `model` указанного профиля и НЕ
 *    трогает llm.active (app.ts handleAdaptModelPost + models.applyModelPatch),
 *    поэтому адаптацию по-прежнему выполняет активный профиль — при выборе
 *    не-активного показываем честную подсказку про llm.active в config.json;
 *  - модельный список сервер проксирует ТОЛЬКО активного профиля: правим
 *    активный → select из models; правим чужой или models:null → ручной ввод
 *    текстовым полем с кнопкой «применить»;
 *  - изменение → POST /api/adapt/model {model, profile} + фидбек «применено»;
 *  - read-only подпись: смена модели не переадаптирует готовые секции.
 */
const MODEL_APPLIED_MS = 1500;

/** подпись профиля в селекте: «name (host)», name нет → «id (host)», host нет → просто name/id */
export function profileLabel(p: AdaptProfile): string {
  const base = p.name ?? p.id;
  return p.host === '' ? base : `${base} (${p.host})`;
}

type ModelPhase =
  | { kind: 'loading' }
  | { kind: 'error'; code: string }
  | {
      kind: 'ready';
      profiles: AdaptProfile[];
      active: string;
      models: string[] | null;
      current: string;
    };

function AdaptModelSection(): ReactElement {
  const [phase, setPhase] = useState<ModelPhase>({ kind: 'loading' });
  const [applied, setApplied] = useState(false);
  /** профиль, выбранный для ПРАВКИ модели (null → активный) */
  const [editingId, setEditingId] = useState<string | null>(null);
  /** черновик ручного поля (null → текущая модель редактируемого профиля) */
  const [manual, setManual] = useState<string | null>(null);
  // fetch при первом открытии панели; размонтирование (панель закрыли) — игнор
  useEffect(() => {
    let alive = true;
    void fetchAdaptModels().then((r) => {
      if (!alive) return;
      setPhase(
        r.kind === 'ok'
          ? { kind: 'ready', profiles: r.profiles, active: r.active, models: r.models, current: r.current }
          : { kind: 'error', code: r.code },
      );
    });
    return () => {
      alive = false;
    };
  }, []);
  useEffect(() => {
    if (!applied) return;
    const t = setTimeout(() => setApplied(false), MODEL_APPLIED_MS);
    return () => clearTimeout(t);
  }, [applied]);

  const applyModel = (profileId: string, model: string): void => {
    void setAdaptModel(model, profileId).then((ok) => {
      if (!ok) return;
      setPhase((p) =>
        p.kind === 'ready'
          ? {
              ...p,
              // current — модель АКТИВНОГО профиля: правка чужого его не меняет
              current: profileId === p.active ? model : p.current,
              profiles: p.profiles.map((pp) => (pp.id === profileId ? { ...pp, model } : pp)),
            }
          : p,
      );
      setApplied(true);
    });
  };

  const title = <h3>Модель ИИ-адаптации</h3>;
  if (phase.kind === 'loading') {
    return (
      <div className="stack" data-testid="adapt-model-section">
        {title}
        <span className="prow" data-testid="adapt-model-loading">
          ⏳…
        </span>
      </div>
    );
  }
  if (phase.kind === 'error') {
    return (
      <div className="stack" data-testid="adapt-model-section">
        {title}
        <span className="prow" data-testid="adapt-model-error">
          {phase.code === 'no_llm_config' ? 'gateway не настроен' : 'модели недоступны (' + phase.code + ')'}
        </span>
      </div>
    );
  }
  // серверный контракт: active ∈ profiles (config.loadLlmConfig), first — страховка
  const active = phase.profiles.find((p) => p.id === phase.active) ?? phase.profiles[0]!;
  const editing = phase.profiles.find((p) => p.id === editingId) ?? active;
  const isActiveEditing = editing.id === active.id;
  // список моделей сервер проксирует только для активного профиля
  const modelList = isActiveEditing ? phase.models : null;
  const manualValue = (manual ?? editing.model).trim();
  return (
    <div className="stack" data-testid="adapt-model-section">
      {title}
      {phase.profiles.length > 1 ? (
        <label className="prow" htmlFor="sr-adapt-profile">
          Править профиль
          <select
            id="sr-adapt-profile"
            data-testid="set-adapt-profile"
            value={editing.id}
            onChange={(e) => {
              setEditingId(e.target.value);
              setManual(null);
            }}
          >
            {phase.profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {profileLabel(p)}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <span className="prow" data-testid="adapt-active-hint">
        активный профиль: {profileLabel(active)} — он и выполняет адаптацию
      </span>
      {modelList !== null ? (
        <label className="prow" htmlFor="sr-adapt-model">
          Модель
          <select
            id="sr-adapt-model"
            data-testid="set-adapt-model"
            value={editing.model}
            onChange={(e) => applyModel(editing.id, e.target.value)}
          >
            {(modelList.includes(editing.model) ? modelList : [editing.model, ...modelList]).map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <div className="stack">
          <span className="prow" data-testid="adapt-model-manual-hint">
            {isActiveEditing
              ? 'список недоступен — имя модели вручную'
              : 'список моделей доступен только для активного профиля — имя модели вручную'}
          </span>
          <div className="chips">
            <input
              data-testid="adapt-model-input"
              type="text"
              maxLength={120}
              aria-label="Имя модели"
              placeholder="Имя модели"
              value={manual ?? editing.model}
              onChange={(e) => setManual(e.target.value)}
            />
            <button
              className="chip"
              data-testid="adapt-model-apply"
              disabled={manualValue === ''}
              onClick={() => {
                if (manualValue !== '') applyModel(editing.id, manualValue);
              }}
            >
              применить
            </button>
          </div>
        </div>
      )}
      {!isActiveEditing ? (
        <span className="prow" data-testid="adapt-inactive-hint">
          смена модели профиля не делает его активным — активный профиль правится в llm.active
          (config.json)
        </span>
      ) : null}
      {applied ? (
        <span className="v" data-testid="adapt-model-applied">
          применено
        </span>
      ) : null}
      <span className="prow" data-testid="adapt-model-note">
        смена модели не переадаптирует готовые секции автоматически — кэш различает модели
      </span>
    </div>
  );
}

export interface SettingsPanelProps {
  settings: Settings;
  /** patch уже клампован; владелец состояния мержит его в свои props */
  onPatch(patch: Partial<Settings>): void;
  onClose(): void;
}

/**
 * Настройки (drawer справа): скорость-по-умолчанию, границы разделов,
 * авто-тайминги, палитра A–F, бюджет поля/пол фита/высота сцены, «театр» и
 * «останавливаться на статике» (план 3.5, решения №8–10). Controlled: значения
 * всегда из props (компонент store НЕ читает), запись — через onPatch в
 * Chrome.patch.
 *
 * Приёмка 2026-11-13: «Точка фиксации» из панели убрана (поле orpRule живёт в
 * store); добавлены «Масштаб интерфейса», «Длительность пауз», «Ширина панели»,
 * свободный слайдер высоты сцены и секция пресетов экрана.
 */
export function SettingsPanel({ settings, onPatch, onClose }: SettingsPanelProps): ReactElement {
  // мини-поле имени пресета (window.prompt блокируется встроенным вебвью — нет)
  const [draft, setDraft] = useState('');
  const savePreset = (name: string): void => {
    const trimmed = name.trim().slice(0, PRESET_NAME_MAX);
    if (trimmed === '') return;
    onPatch({
      presets: upsertPreset(settings.presets, {
        name: trimmed,
        uiScale: settings.uiScale,
        stageHeight: settings.stageHeight,
        panelWidth: settings.panelWidth,
      }),
    });
  };
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const opener = document.activeElement;
    closeRef.current?.focus({ preventScroll: true });
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  return (
    <>
      <div className="panel-scrim" data-testid="panel-scrim" onClick={onClose} />
      <aside
        className="settings-panel"
        data-testid="settings-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sr-settings-title"
        onKeyDown={(e) => {
          if (e.key !== 'Tab') return;
          const controls = e.currentTarget.querySelectorAll<HTMLElement>('button:enabled,input:enabled,select:enabled');
          const first = controls[0];
          const last = controls[controls.length - 1];
          if (e.shiftKey && e.target === first) {
            e.preventDefault();
            last?.focus();
          } else if (!e.shiftKey && e.target === last) {
            e.preventDefault();
            first?.focus();
          }
        }}
      >
        <header className="settings-head">
          <h2 id="sr-settings-title">Настройки</h2>
          <button ref={closeRef} className="iconbtn" data-testid="panel-close" aria-label="Закрыть настройки" title="Esc — закрыть" onClick={onClose}>
            ✕
          </button>
        </header>
        <div className="settings-scroll">
          <section className="settings-section settings-speed">
            <label htmlFor="sr-wpm">Скорость по умолчанию</label>
            <div className="settings-speed-reading">
              <strong data-testid="wpm-default-value">{settings.wpm}</strong>
              <span>слов/мин</span>
            </div>
            <input
              id="sr-wpm"
              data-testid="set-wpm"
              type="range"
              min={MIN_WPM}
              max={MAX_WPM}
              step={WPM_STEP}
              value={settings.wpm}
              aria-valuetext={settings.wpm + ' слов в минуту'}
              style={{ '--speed-fill': ((settings.wpm - MIN_WPM) / (MAX_WPM - MIN_WPM)) * 100 + '%' } as CSSProperties}
              onChange={(e) => onPatch({ wpm: Number(e.target.value) })}
            />
            <div className="settings-range-ends" aria-hidden="true"><span>{MIN_WPM}</span><span>{MAX_WPM}</span></div>
          </section>
          <section className="settings-section">
            <h3>Чтение</h3>
            <label className="prow">
              Границы разделов
              <select
                data-testid="set-boundary"
                value={settings.boundary}
                onChange={(e) => onPatch({ boundary: e.target.value as BoundaryMode })}
              >
                {BOUNDARY_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="prow setting-toggle" htmlFor="sr-auto">
              Учитывать пунктуацию
              <input
                id="sr-auto"
                data-testid="set-auto"
                type="checkbox"
                checked={settings.autoTiming}
                onChange={(e) => onPatch({ autoTiming: e.target.checked })}
              />
            </label>
            <div className="stack">
              <label className="prow" htmlFor="sr-pause-scale">
                Длительность пауз
                <span className="v" data-testid="pause-scale-value">
                  {formatScale(settings.pauseScale)}
                </span>
              </label>
              <input
                id="sr-pause-scale"
                data-testid="set-pause-scale"
                type="range"
                min={PAUSE_SCALE_MIN}
                max={PAUSE_SCALE_MAX}
                step={0.05}
                value={settings.pauseScale}
                onChange={(e) => onPatch({ pauseScale: Number(e.target.value) })}
              />
            </div>
            <label className="prow setting-toggle" htmlFor="sr-static-halt">
              Останавливаться на таблицах и коде
              <input
                id="sr-static-halt"
                data-testid="set-static-halt"
                type="checkbox"
                checked={settings.staticHalt}
                onChange={(e) => onPatch({ staticHalt: e.target.checked })}
              />
            </label>
          </section>
          <section className="settings-section">
            <h3>Палитра</h3>
            <div className="settings-palettes" role="group" aria-label="Палитра">
              {PALETTE_ORDER.map((k) => {
                const palette = PALETTES[k];
                const selected = settings.palette === k;
                return (
                  <button
                    key={k}
                    className={'settings-palette' + (selected ? ' on' : '')}
                    data-testid={`set-palette-${k}`}
                    aria-label={PALETTE_NAMES[k]}
                    aria-pressed={selected}
                    style={{ backgroundColor: palette.bg, color: palette.text }}
                    onClick={() => onPatch({ palette: k })}
                  >
                    <span className="settings-sample" aria-hidden="true">сл<span style={{ color: palette.orp }}>о</span>во</span>
                    <span className="settings-palette-name">{PALETTE_NAMES[k].slice(2)}</span>
                    {selected && <span className="settings-selected" aria-hidden="true">✓</span>}
                  </button>
                );
              })}
            </div>
          </section>
          <section className="settings-section">
            <h3>Экран</h3>
            <label className="prow">
              Направляющие
              <select
                data-testid="set-stage-guides"
                value={settings.stageGuides}
                onChange={(e) => onPatch({ stageGuides: e.target.value as StageGuides })}
              >
                {STAGE_GUIDE_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="prow setting-toggle" htmlFor="sr-theater">
              Приглушать интерфейс при чтении
              <input
                id="sr-theater"
                data-testid="set-theater"
                type="checkbox"
                checked={settings.theater}
                onChange={(e) => onPatch({ theater: e.target.checked })}
              />
            </label>
            <div className="stack">
              <label className="prow" htmlFor="sr-budget">
                Размер поля, букв
                <span className="v" data-testid="budget-value">
                  {settings.fieldBudget}
                </span>
              </label>
              <input
                id="sr-budget"
                data-testid="set-budget"
                type="range"
                min={FIELD_BUDGET_MIN}
                max={FIELD_BUDGET_MAX}
                step={1}
                value={settings.fieldBudget}
                onChange={(e) => onPatch({ fieldBudget: Number(e.target.value) })}
              />
            </div>
            <div className="stack">
              <label className="prow" htmlFor="sr-floor">
                Минимальный кегль, px
                <span className="v" data-testid="floor-value">
                  {settings.fitFloor}
                </span>
              </label>
              <input
                id="sr-floor"
                data-testid="set-floor"
                type="range"
                min={FIT_FLOOR_MIN}
                max={FIT_FLOOR_MAX}
                step={1}
                value={settings.fitFloor}
                onChange={(e) => onPatch({ fitFloor: Number(e.target.value) })}
              />
            </div>
            <div className="stack">
              <label className="prow" htmlFor="sr-stage-height">
                Высота сцены
                <span className="v" data-testid="stage-height-value">
                  {settings.stageHeight} px
                </span>
              </label>
              <input
                id="sr-stage-height"
                data-testid="set-stage-height"
                type="range"
                min={STAGE_HEIGHT_MIN}
                max={STAGE_HEIGHT_MAX}
                step={10}
                value={settings.stageHeight}
                onChange={(e) => onPatch({ stageHeight: Number(e.target.value) })}
              />
            </div>
            <div className="stack">
              <label className="prow" htmlFor="sr-ui-scale">
                Масштаб интерфейса
                <span className="v" data-testid="ui-scale-value">
                  {formatScale(settings.uiScale)}
                </span>
              </label>
              <input
                id="sr-ui-scale"
                data-testid="set-ui-scale"
                type="range"
                min={UI_SCALE_MIN}
                max={UI_SCALE_MAX}
                step={0.05}
                value={settings.uiScale}
                onChange={(e) => onPatch({ uiScale: Number(e.target.value) })}
              />
            </div>
            <div className="stack">
              <label className="prow" htmlFor="sr-panel-width">
                Ширина панели
                <span className="v" data-testid="panel-width-value">
                  {settings.panelWidth} px
                </span>
              </label>
              <input
                id="sr-panel-width"
                data-testid="set-panel-width"
                type="range"
                min={PANEL_WIDTH_MIN}
                max={PANEL_WIDTH_MAX}
                step={10}
                value={settings.panelWidth}
                onChange={(e) => onPatch({ panelWidth: Number(e.target.value) })}
              />
            </div>
          </section>
          <section className="settings-section">
            <h3>Пресеты экрана</h3>
            <div className="stack" data-testid="presets-section">
              <span className="settings-summary" data-testid="presets-current">
                {formatScale(settings.uiScale)} · {settings.stageHeight} px · {settings.panelWidth} px
              </span>
              <div className="chips">
                <input
                  data-testid="preset-name"
                  type="text"
                  maxLength={PRESET_NAME_MAX}
                  aria-label="Имя пресета"
                  placeholder="Имя пресета"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                />
                <button
                  className="chip"
                  data-testid="preset-save"
                  disabled={draft.trim() === ''}
                  onClick={() => {
                    savePreset(draft);
                    setDraft('');
                  }}
                >
                  Сохранить
                </button>
              </div>
              {settings.presets.map((p, i) => (
                <div className="chips" key={p.name}>
                  <button
                    className="chip"
                    data-testid={`preset-apply-${i}`}
                    title="Применить пресет"
                    onClick={() =>
                      onPatch({ uiScale: p.uiScale, stageHeight: p.stageHeight, panelWidth: p.panelWidth })
                    }
                  >
                    {p.name}
                  </button>
                  <button
                    className="chip"
                    data-testid={`preset-remove-${i}`}
                    title="Удалить пресет"
                    aria-label={'Удалить пресет «' + p.name + '»'}
                    onClick={() => onPatch({ presets: settings.presets.filter((_, j) => j !== i) })}
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
          </section>
          <section className="settings-section settings-model">
            <AdaptModelSection />
          </section>
        </div>
      </aside>
    </>
  );
}

// ── Chrome ─────────────────────────────────────────────────────────────────

export interface ChromeProps {
  snap: Snapshot;
  controls: ReaderControls;
  settings: Settings;
  /** владелец состояния применяет патч (Chrome уже сохранил его в store) */
  onSettings(patch: Partial<Settings>): void;
  /** путь из hash-роутера — в хедере показываем basename */
  filename: string;
  /** 0..1; без пропа — оценка по секциям (§N/M), finished ⇒ 1 */
  progress?: number;
  /** сцена (Stage) — встаёт между .sec и треком прогресса, как в макете */
  children?: ReactNode;
  /**
   * «полка» совсем внизу карточки (приёмка 2026-11-12): табы «Контент/Ссылки» +
   * drawer. Порядок внутри .app: сцена → .track → .ft (кнопки-контролы) → shelf.
   */
  shelf?: ReactNode;
  /**
   * Открыта ли drawer-полка (фикс-приёмка 2026-11-15 v5): при `true` нижний
   * drag-кап reserves vh − SHELF_OPEN_BOTTOM_MARGIN (146px) под fixed-sheet
   * панель — карточка не опускается так, что панель без верхней клампы
   * (top = tabs.bottom+6, «не накрывать табы») оставалась бы без места.
   * Владелец полки (Reader.Session / редакторский App) прокидывает tab !== null.
   */
  shelfOpen?: boolean;
  /**
   * план 4 T5: строка-примечание ПОД хедером (например «⚙ текст пересказан ИИ»).
   * Порядок: .hd → headerNote → .sec. Не обязателен — обычный ридинг не меняет вид.
   */
  headerNote?: ReactNode;
}

export function Chrome({
  snap,
  controls,
  settings,
  onSettings,
  filename,
  progress,
  children,
  shelf,
  shelfOpen,
  headerNote,
}: ChromeProps): ReactElement {
  const [open, setOpen] = useState(false);
  const playing = snap.state === 'playing';

  // polish task 6 (§4 «индикатор wpm мигает»): flash при смене snap.wpm (±кнопки,
  // ↑/↓, панель, progress.wpm). reduced-motion флаг читаем один раз на mount
  // (shared-хелпер reduced-motion.ts, per-session setting, spec §10).
  const [reducedMotion] = useState(prefersReducedMotion);
  const prevWpm = useRef(snap.wpm);
  // final review 2 (8aa294e): CSS-анимация НЕ перезапускается от повторной
  // навески того же класса .flash на тот же DOM-узел — серия быстрых ±25 давала
  // одну вспышку. Лечение: монотонный счётчик как React key — каждая смена wpm
  // перемонтирует <span>, @keyframes wpm-flash стартует с нуля; 0 = погашено.
  const [flashSeq, setFlashSeq] = useState(0);
  useEffect(() => {
    if (prevWpm.current === snap.wpm) return;
    prevWpm.current = snap.wpm;
    if (reducedMotion) return;
    setFlashSeq((n) => n + 1);
    const t = setTimeout(() => setFlashSeq(0), WPM_FLASH_MS);
    return () => clearTimeout(t);
  }, [snap.wpm, reducedMotion]);

  // Esc — закрыть (пока панель открыта)
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  // гард глобальных хоткеев (task 11): Space/стрелки из панели не уходят выше.
  // capture НА WINDOW: схлопывает и document-, и window-слушателей Reader в
  // bubble-фазе. Capture-фазные глобальные слушатели Reader невозможны —
  // contract для task 11: вешать keydown в bubble И проверять data-panel-open.
  useEffect(() => {
    if (!open) return;
    const swallow = (e: KeyboardEvent): void => {
      if (!PANEL_KEYS.has(e.key)) return;
      const t = e.target;
      if (t instanceof Element && t.closest('.settings-panel')) e.stopPropagation();
    };
    window.addEventListener('keydown', swallow, true);
    return () => window.removeEventListener('keydown', swallow, true);
  }, [open]);

  // палитра — CSS-переменные: и по клику, и при внешнем изменении settings
  useEffect(() => {
    applyPalette(settings.palette);
  }, [settings.palette]);

  const patch = useCallback(
    (p: Partial<Settings>) => {
      const clean: Partial<Settings> = { ...p };
      if (clean.wpm !== undefined) clean.wpm = clampWpm(clean.wpm);
      // приёмка 2026-11-13: числовые «ползунки» клампим теми же границами, что и
      // store, — onSettings (владелец) и sr.settings не разъезжаются
      if (clean.uiScale !== undefined) clean.uiScale = clampUiScale(clean.uiScale);
      if (clean.pauseScale !== undefined) clean.pauseScale = clampPauseScale(clean.pauseScale);
      if (clean.panelWidth !== undefined) clean.panelWidth = clampPanelWidth(clean.panelWidth);
      if (clean.stageHeight !== undefined) clean.stageHeight = clampStageHeight(clean.stageHeight);
      if (clean.palette !== undefined) applyPalette(clean.palette);
      // мержим В STORE, а не в props: сеанс может нести разовые переопределения
      // (?wpm=, ?flow=), и они не имеют права становиться дефолтами (review I-2)
      saveSettings({ ...loadSettings(), ...clean });
      onSettings(clean); // владелец state применяет патч сам
    },
    [onSettings],
  );

  const close = useCallback(() => setOpen(false), []);
  const toggleOpen = useCallback(() => setOpen((v) => !v), []);

  /*
   * Вертикальное перетаскивание карточки (fix-приёмка): drag за строку хедера,
   * offset в px от центра хранит settings.cardOffset (persist). Живое смещение —
   * локальный state (transform на .app), в store уезжает ОДНА запись на
   * pointerup; двойной клик по хедеру — сброс в 0 (центровать).
   *
   *   Живая приёмка 2026-11-14: лимит drag — ФАКТИЧЕСКОЕ свободное место, а не
   * константа (в высоком кадре ~1000px упор в 300px случался задолго до края).
   * Живая приёмка 2026-11-15 («унесли за нижний край, поднять не даёт»): места
   * КОНТЕЙНЕРА мало — rect .chrome при uiScale ≠ 1 (min-height:calc(100vh − …)
   * внутри zoom-корня) может превышать вьюпорт, а page-scroll отключён (v4):
   * хедер ниже vh−48 = ручка недостижима = карточка застревает. Лечение —
   * инварианты computeVisualOffset (выше в файле): живой free-кламп + ЖЁСТКИЕ
   * капы ОБОИХ якорей cardTop ≥ 4 / cardBottom ≤ vh − 12 (v2: полка с
   * drawer-табами тоже обязана оставаться на экране), при невлазящей карточке
   * приоритет низу; ОДНО клипнутое значение живёт одновременно в transform, в
   * старте drag (мёртвой зоны нет) и в записи store (pointerup self-heal'ит
   * невалидный хранимый offset). CARD_OFFSET_MAX в store — только sanity-рубеж
   * от мусора; при НЕИЗМЕРЕННОМ layout (jsdom, до первого paint) клип = ему.
   * Ресайз окна/кадра: сохранённый offset НЕ переписывается молча — рендер
   * климтит его визуально, в store новое значение уезжает при следующем
   * pointerup. Up-clip (хедер за верхним краем при приоритете низу) спасает
   * dblclick-рескейв по любой свободной точке карточки (onChromeDblClick).
   */
  const rootRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  // null — layout не измерен: визуальный клип заменяется жёстким потолком.
  const [layout, setLayout] = useState<{ containerH: number; cardH: number } | null>(null);
  const measureLayout = useCallback((): void => {
    const c = rootRef.current;
    const k = cardRef.current;
    if (c === null || k === null) return;
    const ch = c.getBoundingClientRect().height;
    const kh = k.getBoundingClientRect().height;
    setLayout(ch > 0 && kh > 0 ? { containerH: ch, cardH: kh } : null);
  }, []);
  // Stage-паттерн: ResizeObserver на .chrome (перетягивание границы Orca-сплита
  // resize окна не даёт), env без RO (jsdom) — резерв window.resize.
  useEffect(() => {
    measureLayout();
    const el = rootRef.current;
    if (el !== null && typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measureLayout);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', measureLayout);
    return () => window.removeEventListener('resize', measureLayout);
  }, [measureLayout]);
  // высота карточки зависит от настроек (сцена, ширина панели) — после их смены
  // свободное место другое, а ни resize окна, ни resize контейнера прийти не обязаны;
  // на drag-grab также measureLayout() вызывается точечно (onHeaderDown).
  useEffect(() => {
    measureLayout();
  }, [measureLayout, settings.uiScale, settings.stageHeight, settings.panelWidth]);

  // Единицы измерения (zoom = inline-свойство rootStyle ниже): в актуальном
  // Chromium getBoundingClientRect возвращает ВНЕШНИЕ px — zoom корня уже
  // домножен на rect; оба rect (контейнер и карточка) и innerHeight — в одной
  // «визуальной» системе. Offset карточки — локальные (до-zoom) px: translateY
  // внутри zoom-корня на экране умножается на zoom. Всю конверсию делает
  // computeVisualOffset (см. формулу у функции). (clientWidth/offsetHeight —
  // наоборот, возвращаются до-zoom; ср. комментарий про fitFs у rootStyle.)
  const geom: DragGeometry | null =
    layout === null ? null : { ...layout, zoom: settings.uiScale, vh: window.innerHeight };
  /** клипнутый visual offset: transform, drag-старт и store-запись — через него. */
  const visual = (v: number): number => computeVisualOffset(v, geom, shelfOpen === true);

  const [drag, setDrag] = useState<{ startY: number; base: number; offset: number } | null>(null);
  const dragging = drag !== null;

  // Space-хоткей (плей/пауза) во время перетаскивания молчит: capture на window
  // снимает событие ДО bubble-слушателя Reader (контракт task 11 — глобальные
  // хоткеи висят в bubble), preventDefault гасит прокрутку страницы. Стрелки
  // намеренно НЕ гардятся: переставлять слова, удерживая карточку, можно.
  useEffect(() => {
    if (!dragging) return;
    const swallow = (e: KeyboardEvent): void => {
      if (e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar') {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener('keydown', swallow, true);
    return () => window.removeEventListener('keydown', swallow, true);
  }, [dragging]);

  const onHeaderDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return;
    if ((e.target as Element).closest('button') !== null) return; // кнопки хедера — не ручка
    // capture держит drag, когда курсор срывается с хедера; в jsdom метода нет — optional call
    e.currentTarget.setPointerCapture?.(e.pointerId);
    measureLayout(); // свежее место на grab: resize мог не прийти (смена высоты карточки)
    // base — ВИДИМАЯ позиция: ОНО ЖЕ, что рисует transform (тот же
    // computeVisualOffset от того же settings.cardOffset) — первый px движения
    // отзывается всегда, «мёртвой зоны» до лимита нет (приёмка 2026-11-15).
    const base = visual(settings.cardOffset);
    setDrag({ startY: e.clientY, base, offset: base });
  };
  const onHeaderMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    // delta указателя — визуальные px, offset — локальные (zoom-корень):
    // делим на zoom, чтобы карточка шла ЗА курсором 1:1 при uiScale ≠ 1
    const zoom = settings.uiScale;
    setDrag((d) => (d === null ? d : { ...d, offset: visual(d.base + (e.clientY - d.startY) / zoom) }));
  };
  const endDrag = (): void => {
    // drag.offset — клипнутый computeVisualOffset (round): в store уходит
    // ровно показанное значение, невалидный хранённый offset self-heal'ится
    if (drag !== null && drag.offset !== settings.cardOffset) patch({ cardOffset: drag.offset });
    setDrag(null);
  };
  // dblclick-рескейв (инвариант v2): при up-clip (карточка физически не влезает
  // в вьюпорт, приоритет отдан нижней полке) хедер-drag-ручка уходит за верхний
  // край — сброс offset доступен двойным кликом по ЛЮБОЙ свободной точке
  // карточки (слушатель на корне .chrome, кнопки/инпуты гардятся target'ом:
  // dblclick по play/±/⚙ — это их собственные клики, не рескейв).
  const onChromeDblClick = (e: MouseEvent<HTMLDivElement>): void => {
    if ((e.target as Element).closest('button, input, select, textarea, a') !== null) return;
    patch({ cardOffset: 0 });
  };
  // рендер-кломп: после ресайза сохранённый offset мог выйти за новое место —
  // визуально НЕ выпускаем за край (с учётом достижимости хедера), но store
  // молча НЕ переписываем — это сделает ближайший pointerup.
  const cardOffset = visual(drag?.offset ?? settings.cardOffset);

  /**
   * I-2 (final review): иконка после клика ОТДАЁТ фокус. Иначе фокус остаётся
   * на <button>, глобальный keydown гарджен, и ←/→/↑/↓/R молчат до первого
   * клика по пустому месту (в Orca-вкладке это и есть основной путь запуска).
   * Клавиатурный фокус (Tab) blur не трогает: он не проходит через click.
   */
  const iconPress = useCallback(
    (fn: () => void) => (e: MouseEvent<HTMLButtonElement>): void => {
      e.currentTarget.blur();
      fn();
    },
    [],
  );

  /** ширина прогресс-бара в % (prototype: Math.round(100*shown/total)) */
  const pct = useMemo(() => {
    if (snap.finished) return 100;
    if (typeof progress === 'number' && Number.isFinite(progress)) {
      return Math.round(100 * Math.min(1, Math.max(0, progress)));
    }
    const total = Math.max(1, snap.section.total);
    return Math.round(100 * Math.min(1, Math.max(0, snap.section.idx / total)));
  }, [progress, snap.finished, snap.section.idx, snap.section.total]);

  const sectionTotal = Math.max(1, snap.section.total);

  // план 3.5 T5 (решение №9): «театр» — на время воспроизведения тонировка
  // всего хрома. Класс на корне: затемняет .hd/div.sec/.pb/.ctl/.tabs/.adapt-note
  // (CSS выше), hover будит. .settings-panel с portal в body под тонировку не
  // попадает — системный слой (fix 2026-11-15), селектор в CSS оставлен.
  const theater = playing && settings.theater;

  // приёмка 2026-11-13: uiScale — inline zoom на корне (Chromium-нативный: не
  // рвёт layout, в отличие от transform:scale); panelWidth — CSS-переменная
  // --appw, её читают width:min(92vw,var(--appw,900px)) у .app (и у блоков
  // Reader/Recents). В Chromium measured clientWidth возвращается в CSS-px ДО
  // zoom ⇒ авто-фит сцены от масштаба не ездит; jsdom zoom игнорирует — тесты
  // фита не затрагиваются.
  const rootStyle = {
    zoom: String(settings.uiScale),
    '--appw': `${settings.panelWidth}px`,
  } as CSSProperties;

  return (
    <div
      ref={rootRef}
      className={'chrome' + (theater ? ' theater' : '') + (dragging ? ' dragging' : '')}
      data-testid="chrome"
      data-state={snap.state}
      style={rootStyle}
      onDoubleClick={onChromeDblClick}
      {...(open ? { 'data-panel-open': 'true' } : {})}
    >
      <style data-chrome dangerouslySetInnerHTML={{ __html: CHROME_CSS }} />
      <div ref={cardRef} className="app" style={{ transform: `translateY(${cardOffset}px)` }}>
        <div
          className="hd"
          onPointerDown={onHeaderDown}
          onPointerMove={onHeaderMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
        >
          <span className="f" data-testid="chrome-file">
            {fileLabel(filename)}
          </span>
          <span data-testid="chrome-count">
            § {Math.min(snap.section.idx + 1, sectionTotal)}/{sectionTotal}
          </span>
          <span className="speedbtns">
            <button
              className="iconbtn"
              data-testid="wpm-down"
              title={`−${WPM_STEP} wpm (↓)`}
              onClick={iconPress(() => controls.nudgeWpm(-WPM_STEP))}
            >
              <Icon path={ICONS.minus} />
            </button>
            <button
              className="iconbtn"
              data-testid="wpm-up"
              title={`+${WPM_STEP} wpm (↑)`}
              onClick={iconPress(() => controls.nudgeWpm(WPM_STEP))}
            >
              <Icon path={ICONS.plus} />
            </button>
            <button
              className="iconbtn"
              data-testid="settings-toggle"
              title="Настройки"
              aria-expanded={open}
              onClick={toggleOpen}
            >
              <Icon path={ICONS.gear} />
            </button>
          </span>
        </div>

        {headerNote}

        <div className="sec" data-testid="chrome-section">
          {snap.section.heading ? `§ ${snap.section.heading}` : '— нажмите Space или ▶ —'}
        </div>

        {children}

        <div className="track" data-testid="progress-track">
          <div className="pb">
            <i data-testid="progress-bar" style={{ width: `${pct}%` }} />
          </div>
        </div>

        <div className="ft">
          <div className="ctl">
            <span className="hints">
              <button
                className="iconbtn"
                data-testid="play-toggle"
                title="Space — плей/пауза"
                onClick={iconPress(() => controls.toggle())}
              >
                <Icon path={playing ? ICONS.pause : ICONS.play} testId={playing ? 'icon-pause' : 'icon-play'} />
              </button>
              <button
                className="iconbtn"
                data-testid="restart-section"
                title="R — перечитать раздел"
                onClick={iconPress(() => controls.restartSection())}
              >
                <Icon path={ICONS.restart} />
              </button>
              <button
                className="iconbtn"
                data-testid="next-section"
                title="Перейти к следующему разделу"
                onClick={iconPress(() => controls.jumpNextSection())}
              >
                <Icon path={ICONS.next} />
              </button>
            </span>
            <span key={flashSeq} className={flashSeq > 0 ? 'wpmbox flash' : 'wpmbox'} data-testid="wpm-badge">
              {snap.wpm} <small>WPM</small>
            </span>
          </div>
        </div>

        {shelf}
      </div>

      {/*
       * fix 2026-11-15 (требование владельца): панель настроек — СИСТЕМНЫЙ слой,
       * uiScale (inline zoom на корне, см. rootStyle) не имеет права её масштабировать.
       * внутри .chrome position:fixed наследует zoom (ширина/шрифты/отступы ехали бы
       * за масштабом), поэтому панель рендерится через createPortal(document.body):
       *  - React-дерево НЕ рвётся: пропсы и события (capture-гард closest('.settings-panel')
       *    — target-based, не зависит от иерархии) работают как раньше;
       *  - теряется только CSS-наследие от .chrome — а палитра ложится на
       *    documentElement (applyPalette), так что var(--bg/--panel/…) панель получает;
       *  - data-panel-open остаётся на корне .chrome: Reader.settingsPanelOpen()
       *    и drawer-гард читают его через document.querySelector — portal не ломает;
       *  - theater-затемнение (.theater .settings-panel) до portal-панели больше
       *    не дотягивается — намеренно: системный слой не тонирован карточки;
       *  - drag карточки (translateY на .app) панель не тянет — верно, она fixed;
       *  - Tab-порядок: панель в конце body — приемлемо для модального слоя (role=dialog).
       */}
      {open
        ? createPortal(<SettingsPanel settings={settings} onPatch={patch} onClose={close} />, document.body)
        : null}
    </div>
  );
}
