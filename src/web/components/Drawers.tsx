import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactElement,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import type { ReadingProgram, Reference, Section } from '../../core/types.ts';
import type { StaticSnapshot } from '../useReader.ts';

/**
 * Drawers — полка «Контент / Главы / Ссылки» (план 3.5 T4, решения №5/№6),
 * вынесенная из Reader.tsx в реюзабельный компонент (приёмка 2026-11-13):
 * редакторDocs строит те же табы на своих данных. Правила переноса:
 *  - ПОВЕДЕНИЕ/разметка/DOM-пины (data-testid, классы, текст) — 1-в-1 из
 *    Reader.tsx, тесты Reader.test на drawer обязаны остаться зелёными;
 *  - компоненты читают ТОЛЬКО props (никакого fetch/Router/store);
 *  - unread/read-логика инкапсулирована в хуке useDrawerState — редактору
 *    довольно передать sections/references/statics.
 *
 * Приёмка 2026-11-14:
 *  - B: третий таб «Главы» — все секции программы (включая break-секции),
 *    активная (текущая позиция сеанса) подсвечена, пройденные с ✓,
 *    клик = controls.jumpToSection(i) (engine.seek, paused — сам не играет);
 *  - C: таб-состояние ПОДНИМАЕМОЕ (props tab/onTabChange): владелец (Reader /
 *    редакторский App) держит его ВНЕ Session — открытая полка переживает
 *    «Заново», mtime-reload и смену режима. Не передан — внутреннее состояние
 *    (обратная совместимость одиночного рендера/тестов). unread-бейджи при
 *    этом НЕ наследуются между сеансами: счётчик `seen` живёт внутри и
 *    пересчитывается по statics нового сеанса.
 */

/**
 * UI-слой — «полка» между треком прогресса и кнопками-контролами (fix-приёмка):
 * кнопки-таба с SVG-иконками (стиль Chrome: инлайновый material-path 24×24,
 * fill currentColor) — постоянный ряд В shelf-слоте карточки; drawer-панель —
 * fixed sheet ВНЕ карточки (portal в body), от нижнего края полоски табов
 * (+6px) до низа вьюпорта, см. шапку «Высота/позиция» ниже.
 *  - «Контент»: items из staticPass (label, §секции, подпись «прошли при чтении»,
 *    html через тот же sanitized .tablecard-рендер, что и сцена); unread-бейдж
 *    (число, 0 → скрыт), открытие таба обнуляет unread;
 *  - «Главы» (приёмка 2026-11-14 B): program.sections (все, включая break),
 *    строка «§ N — заголовок» (преамбула → «Начало»), подзаголовок — число слов
 *    секции; активная подсвечена (▶), пройденные — ✓; клик = onJumpSection(i).
 *    БЕЗ unread-бейджа: «прочитано» здесь — позиция сеанса, а не событие.
 *  - «Ссылки»: program.references, группировка по sectionIdx с заголовками
 *    секций. БЕЗ unread-бейджа: ссылки известны с момента сборки программы,
 *    события «прошли» для них нет — число «непрочитанных» врало бы.
 *
 * Live-приёмка 2026-11-15 (redizайн «Ссылок»): ОДНА строка = одна ссылка —
 * [иконка 14px --dim] [анкор 13px normal ≤55% ellipsis] …spacer… [url 11px
 * mono --dim]; hover строки — panel-фон; разделитель — под заголовком группы
 * (не под каждой ссылкой); автолинк (анкор===url) не дублирует url-хвост;
 * относительный/не http(s)/mailto url — span с tooltip, не кликается;
 * `onOpenUrl` (прокидывается редакторским App): в изолированном фрейме
 * window.open/<a target> может блокироваться, поэтому клик = действие
 * владельца (редактор: копировать в буфер + тост «скопировано»), <a> НЕ
 * создаётся. SPA (Reader) проп НЕ передаёт — обычные <a target=_blank>.
 *  - tab-кнопка со статикой всегда видима; пустой таб — «пусто»-строка.
 *
 * Высота/позиция (fix-приёмка 2026-11-15 v5, после живой приёмки со скрином):
 * v4-кламба top = min(cardBottom+6, vh−140) на опущенной к низу карточке
 * ЗАКИДАЛА панель на полоску табов («Контент/Главы/Ссылки», z panel 30) —
 * закрыть/переключить полку было невозможно. v5 — два правила:
 *  1. панель НИКОГДА не накрывает табы: top = rect(.tabs).bottom + 6, без
 *     верхней клампы. Мало места (<140px) — панель КОРОЧЕ (минимума высоты
 *     нет), контент скроллится внутри, табы кликабельны всегда;
 *  2. low-card резервирует низ снаружи: Chrome.computeVisualOffset при
 *     shelfOpen не выпускает cardBottom за vh − 146 (см. Chrome.tsx).
 *  3. страница не скроллится НИКОГДА (PAGE_SHELL_CSS: html,body overflow:hidden);
 *  4. сцена/карточка не двигаются при open/close/смене таба — drawer ВНЕ DOM
 *     карточки (createPortal в document.body), layout .app от него не зависит.
 * measure(): rect берётся НЕ от карточки целиком, а от самой полоски табов
 * (anchorRef === .tabs — её нижний ряд): top = rect(.tabs).bottom + 6 — ровно
 * под табы, никакой клампы. Пересчёты: ResizeObserver на карточку (.app —
 * восходящий от якоря, изменение её размера двигает и табы) + MutationObserver
 * на style-атрибут .app (drag карточки — transform, на который RO НЕ реагирует)
 * + window resize; все события сливаются в один rAF-дебаунс.
 * jsdom: rect нули → top=6px, без крэша.
 * Токены палитры — от applyPalette на <html>; zoom .chrome (uiScale) панель из
 * portal не масштабирует — ровнo как панель настроек (системный слой, 51331f4).
 */
export const DRAWER_CSS = `
.tabs{display:flex;gap:8px;padding:8px 14px;background:var(--panel);border-top:1px solid var(--line)}
.tab{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--line);background:var(--bg);color:var(--dim);border-radius:16px;padding:5px 12px;font:inherit;font-size:12px;cursor:pointer;transition:.12s}
.tab:hover{color:var(--text);border-color:var(--text)}
.tab svg{width:14px;height:14px;fill:currentColor}
.tab.open{border-color:var(--amber);color:var(--text);font-weight:600}
.tab-badge{min-width:18px;height:18px;padding:0 5px;border-radius:9px;background:var(--amber);color:var(--bg);font:700 10.5px 'IBM Plex Mono',ui-monospace,monospace;display:inline-flex;align-items:center;justify-content:center}
/* drawer — fixed sheet (portal в body, см. шапку): top инлайном из measure()
   (низ полоски табов +6px, БЕЗ клампы vh−140 — панель никогда не накрывает
   табы), высота — до низа вьюпорта (bottom:0), контент скроллит ВНУТРИ
   (overflow-y:auto); мало места — панель короче, минимума высоты нет */
.drawer{position:fixed;top:0;left:0;right:0;bottom:0;z-index:30;overflow-y:auto;display:flex;flex-direction:column;gap:8px;padding:12px 16px;background:var(--panel,#1a1f29);color:var(--text,#eef2f6);border:1px solid var(--line,#2a3140);border-radius:14px 14px 0 0;box-shadow:0 12px 40px rgb(0 0 0/.35);font:400 12.5px 'Golos Text',system-ui,sans-serif}
.drawer-empty{color:var(--dim);font-size:11.5px}
/* заголовок группы: 11px --dim, разделитель — ЗДЕСЬ (не под каждой ссылкой) */
.drawer-group{font-size:11px;color:var(--dim);letter-spacing:.08em;margin-top:10px;padding-bottom:4px;border-bottom:1px solid var(--line)}
.drawer-group-block{display:flex;flex-direction:column;gap:2px;min-width:0}
.drawer-group-block:first-child .drawer-group{margin-top:0}
.section-row{display:flex;align-items:baseline;gap:8px;width:100%;text-align:left;border:1px solid transparent;background:transparent;color:var(--text);font:inherit;font-size:12.5px;padding:5px 8px;border-radius:8px;cursor:pointer}
.section-row:hover{border-color:var(--line);background:var(--panel)}
.section-row .mark{flex:none;width:14px;color:var(--prog);font-size:11px}
.section-row .name{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.section-row .words{flex:none;color:var(--dim);font-size:10.5px}
.section-row[data-state='active']{border-color:var(--amber);background:var(--panel);font-weight:600}
.content-item{display:flex;flex-direction:column;gap:6px;border:1px solid var(--line);border-radius:10px;padding:8px 10px;background:var(--panel)}
.content-item .head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;cursor:pointer}
.content-item .kind{font-weight:700;color:var(--text)}
.content-item .sec{color:var(--dim)}
.content-item .gone{margin-left:auto;font-size:10.5px;color:var(--prog);white-space:nowrap}
.content-item .tablecard{align-self:stretch;max-width:100%;overflow-x:auto}
/* «Ссылки» (redizайн 2026-11-15): одна flex-строка = одна ссылка; hover —
   panel-фон; url — mono --dim end-ellipsis; анкор — normal weight ≤55%. */
.link-row{display:flex;align-items:baseline;gap:8px;padding:4px 8px;border-radius:8px;min-width:0}
.link-row:hover{background:var(--panel)}
.lk-ico{flex:none;width:14px;height:14px;align-self:center;fill:var(--dim)}
.lk-anchor{flex:0 1 auto;min-width:0;max-width:55%;border:0;background:none;padding:0;margin:0;color:var(--text);font-family:inherit;font-size:13px;font-weight:400;text-align:left;text-decoration:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer}
.lk-anchor:hover{color:var(--prog)}
.lk-anchor.noop{cursor:default}
.lk-anchor.noop:hover{color:var(--text)}
.lk-url{flex:1 1 auto;min-width:0;text-align:right;font:11px 'IBM Plex Mono',ui-monospace,monospace;color:var(--dim);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
@media (prefers-reduced-motion: reduce){.tab{transition:none}}
`;

/** иконки табов — инлайновые material-path в стиле ICONS (Chrome.tsx) */
export const TAB_ICONS = {
  content: 'M4 5h16v2H4V5Zm0 6h16v2H4v-2Zm0 6h10v2H4v-2Z', // строки-контент
  sections: 'M4 10.53a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3Zm0 5a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3Zm0 5a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3ZM9 19h12v-2H9v2Zm0-6h12v-2H9v2Zm0-8v2h12V5H9Z', // content-list
  links: 'M3.9 12a3.1 3.1 0 0 1 3.1-3.1h4V7H7a5 5 0 0 0 0 10h4v-1.9H7A3.1 3.1 0 0 1 3.9 12ZM8 13h8v-2H8v2Zm9-6h-4v1.9h4a3.1 3.1 0 0 1 0 6.2h-4V17h4a5 5 0 0 0 0-10Z',
} as const;

/**
 * иконки строк таба «Ссылки» (redizайн 2026-11-15): тот же стиль, что у
 * таб-иконок — link-2 (переиспользуем TAB_ICONS.links) и material picture
 * (рамка + горы + солнце, 24×24, fill → --dim в CSS). kind === 'image'
 * берёт LINK_ICONS.image, иначе — link.
 */
export const LINK_ICONS = {
  link: TAB_ICONS.links,
  image:
    'M21 19V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2ZM8.5 13.5 11 16.5l3.5-4.5 4.5 6H5l3.5-4.5Zm6 0a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3Z',
} as const;

export type TabKey = 'content' | 'sections' | 'links' | null;

/** переключатель: клик по активному табу закрывает drawer, по неактивному — открывает */
export function nextTab(cur: TabKey, hit: Exclude<TabKey, null>): TabKey {
  return cur === hit ? null : hit;
}

/** число слов секции (static-блоки — 0): подзаголовок строки «Главы» */
export function sectionWordCount(s: Section): number {
  return s.blocks.reduce((n, b) => n + (b.kind === 'words' ? b.words.length : 0), 0);
}

export interface DrawerContentItem {
  key: string;
  sectionIdx: number;
  label: 'table' | 'code';
  heading: string | null;
  html: string;
}

export interface DrawerLinkGroup {
  sectionIdx: number;
  heading: string | null;
  refs: { url: string; title: string; kind: Reference['kind'] }[];
}

export interface DrawerState {
  statics: readonly StaticSnapshot[];
  references: readonly Reference[];
  sections: ReadingProgram['sections'];
  /**
   * Controlled-таб (приёмка 2026-11-14 C): состояние держит ВЛАДЕЛЕЦ вне
   * Session — открытая полка переживает «Заново»/reload/смену режима.
   * Не передан — внутреннее useState (одиночный рендер, старые тесты).
   */
  tab?: TabKey;
  onTabChange?(tab: TabKey): void;
}

export interface DrawerStateResult {
  tab: TabKey;
  /** клик по табу: открыть/закрыть; открытие «Контента» гасит unread */
  toggle(hit: Exclude<TabKey, null>): void;
  /** Esc (fix-приёмка v2): закрыть drawer, unread-счётчик НЕ трогать */
  close(): void;
  unreadCount: number;
  items: DrawerContentItem[];
  groups: DrawerLinkGroup[];
  referenceCount: number;
}

/**
 * Состояние полки: `tab` (открыт/закрыт) и `seen` — сколько staticPass уже
 * просмотрено («открыли таб → unread→read»; новые проходы после этого снова
 * копят бейдж). Производные (items/groups) — из props, порядок — документный.
 * `tab` controlled (props.tab !== undefined) ⇒ пишет через onTabChange;
 * `seen` controlled НЕ бывает: он позиционный внутри сеанса и при перемонте
 * Session обязан пересчитываться по новым statics (иначе бейдж врёт).
 */
export function useDrawerState({
  statics,
  references,
  sections,
  tab: outerTab,
  onTabChange,
}: DrawerState): DrawerStateResult {
  const [innerTab, setInnerTab] = useState<TabKey>(null);
  const [seen, setSeen] = useState(0);
  const tab = outerTab !== undefined ? outerTab : innerTab;
  const toggle = (hit: Exclude<TabKey, null>): void => {
    const next = nextTab(tab, hit);
    if (onTabChange !== undefined) onTabChange(next);
    else setInnerTab(next);
    if (next === 'content') setSeen(statics.length); // unread → read
  };
  // Esc (fix-приёмка v2): закрыть, не трогая unread («открыть глазами» уже засчитано)
  const close = (): void => {
    if (tab === null) return;
    if (onTabChange !== undefined) onTabChange(null);
    else setInnerTab(null);
  };
  const unreadCount = Math.max(0, statics.length - seen);
  const items: DrawerContentItem[] = statics.map((s) => {
    const blk = sections[s.sectionIdx]?.blocks[s.blockIdx];
    return {
      key: `${s.sectionIdx}.${s.blockIdx}`,
      sectionIdx: s.sectionIdx,
      label: s.label,
      heading: sections[s.sectionIdx]?.heading ?? null,
      html: blk && blk.kind === 'static' ? blk.html : '',
    };
  });
  const bySection = new Map<number, DrawerLinkGroup>();
  for (const r of references) {
    let g = bySection.get(r.sectionIdx);
    if (!g) {
      g = {
        sectionIdx: r.sectionIdx,
        heading: sections[r.sectionIdx]?.heading ?? null,
        refs: [],
      };
      bySection.set(r.sectionIdx, g);
    }
    g.refs.push({ url: r.url, title: r.title, kind: r.kind });
  }
  return { tab, toggle, close, unreadCount, items, groups: [...bySection.values()], referenceCount: references.length };
}

export interface DrawerPanelProps {
  tab: Exclude<TabKey, null>;
  items: readonly DrawerContentItem[];
  groups: readonly DrawerLinkGroup[];
  /** число ссылок для «пусто»-ветки и заголовка-счётчика (program-agnostic) */
  referenceCount: number;
  /** таб «Главы»: секции программы, активная (позиция сеанса), клик-переход */
  sections?: readonly Section[];
  activeSection?: number | null;
  onJumpSection?(sectionIdx: number): void;
  /**
   * embedded-режим (редакторский кадр): клик по кликабельной ссылке отдаётся
   * владельцу (он решает: копировать в буфер, свой window.open, …) — <a>
   * НЕ рендерится. Не передан (SPA/Reader) — обычные <a target=_blank>.
   */
  onOpenUrl?(url: string): void;
  /**
   * Якорь для measure() (fix-приёмка v5): SectionTabs передаёт ref на полоску
   * .tabs; панель меряет ЕЁ rect.bottom (top = rect(.tabs).bottom + 6 — ровно
   * под табами, panel их не накрывает). Наблюдатели (RO/MO) висят на восходящем
   * .app (карточке): drag меняет transform именно на ней. Нет ref (одиночный
   * рендер, jsdom) — от rect нули → top = 6px, без крэша.
   */
  anchorRef?: { readonly current: HTMLElement | null };
}

/** url, который браузер/ОС реально может открыть: абсолютный http(s) или mailto */
const OPENABLE_URL = /^(?:https?:|mailto:)/i;

/**
 * Эталонный минимум видимой высоты панели, px. v5: САМА панель его больше не
 * обеспечивает (клампа vh−140 убрана — она накрывала табы); величина — контрак
 * для drag-резерва: Chrome.computeVisualOffset при shelfOpen не выпускает
 * cardBottom за vh − (DRAWER_MIN_HEIGHT + 6) (SHELF_OPEN_BOTTOM_MARGIN).
 * Физически места меньше — панель короче, контент скроллится внутри.
 */
export const DRAWER_MIN_HEIGHT = 140;

/**
 * Инлайн-top fixed sheet: ровно нижний край полоски табов +6px, не выше нуля.
 * НИКАК верхней клампы по высоте вьюпорта (v5): clamp vh−140 поднимал панель
 * ВЫШЕ низа карточки и накрывал табы — закрыть/переключить полку было нельзя.
 * Anchor — полоска .tabs (её rect.bottom), а не карточка: табы — последний
 * ряд карточки, панель старует строго ПОД их строкой, не перекрывая НИКОГДА.
 */
export function drawerTop(anchor: Element | null): string {
  const bottom = anchor === null ? 0 : anchor.getBoundingClientRect().bottom;
  return `${Math.max(0, bottom + 6)}px`;
}

interface LinkRowProps {
  r: DrawerLinkGroup['refs'][number];
  onOpenUrl?: (url: string) => void;
}

/**
 * Строка «Ссылок» (live-приёмка 2026-11-15): ОДНА flex-строка — иконка kind,
 * анкор (13px, normal, ≤55%, ellipsis), url-хвост (mono 11px --dim, right,
 * ellipsis). Автолинк (анкор===url) url-хвост НЕ дублирует. Три состояния
 * анкор-элемента (data-testid="link-anchor"):
 *  - SPA + http(s)/mailto → <a target=_blank rel=noopener noreferrer>;
 *  - embedded (onOpenUrl) → <button>, клик = onOpenUrl(url) (в изолированном
 *    фрейме навигация блокируется, владелец копирует url в буфер);
 *  - относительный/иная схема → span.noop + tooltip, НЕ кликается.
 */
function LinkRow({ r, onOpenUrl }: LinkRowProps): ReactElement {
  const openable = OPENABLE_URL.test(r.url.trim());
  const autoLink = r.title === r.url; // анкор и есть url — хвост не дублируем
  const anchor = openable ? (
    onOpenUrl === undefined ? (
      <a
        className="lk-anchor"
        data-testid="link-anchor"
        href={r.url}
        target="_blank"
        rel="noopener noreferrer"
        title={r.url}
      >
        {r.title}
      </a>
    ) : (
      <button type="button" className="lk-anchor" data-testid="link-anchor" title={r.url} onClick={() => onOpenUrl(r.url)}>
        {r.title}
      </button>
    )
  ) : (
    <span className="lk-anchor noop" data-testid="link-anchor" title="относительный путь — недоступен вне исходного документа">
      {r.title}
    </span>
  );
  return (
    <div className="link-row" data-testid="link-row">
      <svg className="lk-ico" viewBox="0 0 24 24" aria-hidden="true">
        <path d={r.kind === 'image' ? LINK_ICONS.image : LINK_ICONS.link} />
      </svg>
      {anchor}
      {!autoLink && (
        <span className="lk-url" data-testid="link-url" title={r.url}>
          {r.url}
        </span>
      )}
    </div>
  );
}

/**
 * drawer-панель — fixed sheet ВНЕ карточки (fix-приёмка 2026-11-15 v4/v5):
 * createPortal в document.body (тот же приём, что у панели настроек — системный
 * слой не масштабуется zoom-ом .chrome и не участвует в layout карточки);
 * позиция — CSS position:fixed + ИнЛАЙН top из measure(): низ полоски табов
 * (.tabs) +6px, без верхней клампы (v5: панель НИКОГДА не накрывает табы,
 * см. drawerTop). Bottom:0 — панель занимает всё оставшееся место до низа
 * экрана, контент скроллится внутри.
 * Пересчёт top: ResizeObserver на карточку (.app — восходящий от якоря) +
 * MutationObserver на её style-атрибут (drag карточки меняет transform — RO на
 * него НЕ реагирует) + window resize, всё сливается в один rAF-дебаунс;
 * cleanup при unmount/смене таба.
 */
export function DrawerPanel({ anchorRef, ...sheet }: DrawerPanelProps): ReactElement {
  const panelRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (panel === null) return undefined;
    // МЕРЯЕМ полоску табов (top строго под ней), НАБЛЮДАЕМ карточку: drag —
    // transform на .app, RO/MO на самой .tabs его не увидят.
    const strip: Element | null = anchorRef?.current ?? null;
    const anchor: Element | null = strip?.closest('.app') ?? strip;
    const measure = (): void => {
      panel.style.top = drawerTop(strip);
    };
    measure(); // синхронно до первого paint
    let raf = 0;
    const schedule = (): void => {
      if (typeof requestAnimationFrame !== 'function') {
        measure(); // env без rAF — считаем сразу (события и так батчатся)
        return;
      }
      if (raf !== 0) return; // один общий rAF-дебаунс: merge RO/MO/resize
      raf = requestAnimationFrame(() => {
        raf = 0;
        measure();
      });
    };
    const ro = typeof ResizeObserver !== 'undefined' && anchor !== null ? new ResizeObserver(schedule) : null;
    if (ro !== null && anchor !== null) ro.observe(anchor);
    // transform при drag — не «размер», RO его не видит: следим за style-атрибутом якоря
    const mo = typeof MutationObserver !== 'undefined' && anchor !== null ? new MutationObserver(schedule) : null;
    if (mo !== null && anchor !== null) mo.observe(anchor, { attributes: true, attributeFilter: ['style'] });
    window.addEventListener('resize', schedule);
    return () => {
      if (raf !== 0 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
      ro?.disconnect();
      mo?.disconnect();
      window.removeEventListener('resize', schedule);
    };
  }, [anchorRef, sheet.tab]);
  return createPortal(<DrawerSheet {...sheet} panelRef={panelRef} />, document.body);
}

/** сама панель (portal-обёртка — в DrawerPanel); root-div получает panelRef для measure() */
function DrawerSheet({
  tab,
  items,
  groups,
  referenceCount,
  sections = [],
  activeSection = null,
  onJumpSection,
  onOpenUrl,
  panelRef,
}: DrawerPanelProps & { panelRef?: RefObject<HTMLDivElement | null> }): ReactElement {
  if (tab === 'content') {
    return (
      <div className="drawer" data-testid="drawer-content" role="region" aria-label="Контент" ref={panelRef}>
        {items.length === 0 && <div className="drawer-empty">пока ничего — таблицы и код появятся здесь после прохода</div>}
        {items.map((it) => (
          <div className="content-item" key={it.key} data-testid="content-item">
            <div className="head">
              <span className="kind">{it.label === 'table' ? 'таблица' : 'код'}</span>
              <span className="sec">§ {it.heading ?? String(it.sectionIdx + 1)}</span>
              <span className="gone">прошли при чтении</span>
            </div>
            {/* sanitized html: строку произвёл core/buildProgram.staticHtml (C-1) */}
            <div className="tablecard" dangerouslySetInnerHTML={{ __html: it.html }} />
          </div>
        ))}
      </div>
    );
  }
  if (tab === 'sections') {
    return (
      <div className="drawer" data-testid="drawer-sections" role="region" aria-label="Главы" ref={panelRef}>
        {sections.length === 0 && <div className="drawer-empty">в документе нет секций</div>}
        {sections.map((s, i) => {
          const state = activeSection === null ? 'todo' : i < activeSection ? 'read' : i === activeSection ? 'active' : 'todo';
          return (
            <button
              type="button"
              key={i}
              className="section-row"
              data-testid="section-row"
              data-state={state}
              title="Перейти к главе (пауза на первом слове)"
              onClick={() => onJumpSection?.(i)}
            >
              <span className="mark">{state === 'read' ? '✓' : state === 'active' ? '▶' : ''}</span>
              <span className="name">§ {i + 1} — {s.heading ?? 'Начало'}</span>
              <span className="words">{sectionWordCount(s)} сл.</span>
            </button>
          );
        })}
      </div>
    );
  }
  return (
    <div className="drawer" data-testid="drawer-links" role="region" aria-label="Ссылки" ref={panelRef}>
      {referenceCount === 0 && <div className="drawer-empty">в документе нет ссылок</div>}
      {groups.map((g) => (
        <div key={g.sectionIdx} className="drawer-group-block">
          <div className="drawer-group">§ {g.heading ?? String(g.sectionIdx + 1)}</div>
          {g.refs.map((r, i) => (
            <LinkRow key={`${r.url}:${i}`} r={r} onOpenUrl={onOpenUrl} />
          ))}
        </div>
      ))}
    </div>
  );
}

export interface SectionTabsProps {
  program: ReadingProgram;
  statics: readonly StaticSnapshot[];
  /** активная секция (текущая позиция сеанса); null — позиции ещё нет */
  activeSection?: number | null;
  /** клик по главе: переход (владелец wiring-ит controls.jumpToSection) */
  onJumpSection?(sectionIdx: number): void;
  /** controlled-таб (приёмка C): состояние у владельца ВНЕ Session */
  tab?: TabKey;
  onTabChange?(tab: TabKey): void;
  /** embedded-режим (редакторский кадр): клик по ссылке — действие владельца, см. DrawerPanelProps */
  onOpenUrl?(url: string): void;
}

/**
 * Табы «Контент/Главы/Ссылки» + drawer: состояние `tab` — controlled от
 * владельца (Reader/редакторский App) либо внутреннее, см. useDrawerState;
 * разметка — DOM-пины прежнего Reader.SectionTabs (не менять: тесты Reader.test).
 */
export function SectionTabs({
  program,
  statics,
  activeSection = null,
  onJumpSection,
  tab: outerTab,
  onTabChange,
  onOpenUrl,
}: SectionTabsProps): ReactElement {
  const d = useDrawerState({
    statics,
    references: program.references,
    sections: program.sections,
    tab: outerTab,
    onTabChange,
  });
  // fix-приёмка v4: ref на полоску табов — по нему DrawerPanel найдёт восходящий
  // .app (карточку) и измерит инлайн-top fixed sheet (низ карточки +6px).
  const tabsRef = useRef<HTMLDivElement>(null);
  const press = (hit: Exclude<TabKey, null>) => (e: MouseEvent<HTMLButtonElement>): void => {
    e.currentTarget.blur(); // как iconbtn в Chrome: фокус не глушит стрелки (I-2)
    d.toggle(hit);
  };
  // Esc — закрыть drawer (fix-приёмка v2). Слушатель перезаписывается каждый
  // render (обработчик всегда свежий, тот же приём, что у клавиатуры редакторского
  // Session): вешаем только при открытом state, cleanup снимает сам.
  // Открытая панель настроек имеет приоритет: первый Esc закрывает панель (Chrome),
  // drawer при data-panel-open молчит — не конкурируем за одну клавишу.
  useEffect(() => {
    if (d.tab === null) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && document.querySelector('[data-panel-open]') === null) d.close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: DRAWER_CSS }} />
      <div className="tabs" data-testid="section-tabs" ref={tabsRef}>
        <button
          className={'tab' + (d.tab === 'content' ? ' open' : '')}
          data-testid="tab-content"
          title="Прошедшая при чтении статика (таблицы/код)"
          aria-expanded={d.tab === 'content'}
          onClick={press('content')}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d={TAB_ICONS.content} />
          </svg>
          Контент
          {d.unreadCount > 0 && <span className="tab-badge" data-testid="tab-content-badge">{d.unreadCount}</span>}
        </button>
        <button
          className={'tab' + (d.tab === 'sections' ? ' open' : '')}
          data-testid="tab-sections"
          title="Главы документа — клик для перехода"
          aria-expanded={d.tab === 'sections'}
          onClick={press('sections')}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d={TAB_ICONS.sections} />
          </svg>
          Главы
        </button>
        <button
          className={'tab' + (d.tab === 'links' ? ' open' : '')}
          data-testid="tab-links"
          title="Ссылки документа"
          aria-expanded={d.tab === 'links'}
          onClick={press('links')}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d={TAB_ICONS.links} />
          </svg>
          Ссылки
          {d.referenceCount > 0 && <span data-testid="tab-links-count">{d.referenceCount}</span>}
        </button>
      </div>

      {d.tab !== null && (
        <DrawerPanel
          tab={d.tab}
          items={d.items}
          groups={d.groups}
          referenceCount={d.referenceCount}
          sections={program.sections}
          activeSection={activeSection}
          onJumpSection={onJumpSection}
          onOpenUrl={onOpenUrl}
          anchorRef={tabsRef}
        />
      )}
    </>
  );
}
