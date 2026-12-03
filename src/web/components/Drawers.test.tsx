import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DRAWER_CSS,
  DrawerPanel,
  LINK_ICONS,
  SectionTabs,
  TAB_ICONS,
  nextTab,
  useDrawerState,
} from './Drawers.tsx';
import { renderHook } from '@testing-library/react';
import type { ReadingProgram, Reference } from '../../core/types.ts';
import type { StaticSnapshot } from '../useReader.ts';

/**
 * Drawers — реюзабельная полка «Контент/Ссылки» (приёмка 2026-11-13 #5):
 * DOM-пины перенесены из Reader.tsx 1-в-1 (сковажены Reader.test), здесь
 * пиннится ПУБЛИЧНЫЙ API для редактора: чистые props, хук useDrawerState.
 */

const program: ReadingProgram = {
  sections: [
    {
      heading: 'Альфа',
      level: 1,
      break: true,
      blocks: [
        { kind: 'words', words: [{ text: 'раз', pauseAfter: 1 }] },
        { kind: 'static', html: '<table><tr><td>T</td></tr></table>' },
      ],
    },
    { heading: 'Бета', level: 1, break: true, blocks: [] },
  ],
  references: [
    { url: 'https://a.example', title: 'Эй', kind: 'link', sectionIdx: 0 },
    { url: 'https://b.example', title: 'Бэ', kind: 'link', sectionIdx: 1 },
  ],
  meta: { title: 't', wordCount: 1 },
};
const statics: StaticSnapshot[] = [{ sectionIdx: 0, blockIdx: 1, label: 'table' }];

afterEach(cleanup);

describe('Drawers: чистые функции/хук', () => {
  it('nextTab: повторный клик по активному закрывает, по неактивному — переключает', () => {
    expect(nextTab(null, 'content')).toBe('content');
    expect(nextTab('content', 'content')).toBeNull();
    expect(nextTab('content', 'links')).toBe('links');
    expect(nextTab('links', 'content')).toBe('content');
  });

  it('useDrawerState: items из statics (html/heading), groups по секциям, unread → read', () => {
    const { result } = renderHook(() =>
      useDrawerState({ statics, references: program.references, sections: program.sections }),
    );
    expect(result.current.tab).toBeNull();
    expect(result.current.unreadCount).toBe(1);
    expect(result.current.items).toEqual([
      { key: '0.1', sectionIdx: 0, label: 'table', heading: 'Альфа', html: '<table><tr><td>T</td></tr></table>' },
    ]);
    expect(result.current.groups).toEqual([
      { sectionIdx: 0, heading: 'Альфа', refs: [{ url: 'https://a.example', title: 'Эй', kind: 'link' }] },
      { sectionIdx: 1, heading: 'Бета', refs: [{ url: 'https://b.example', title: 'Бэ', kind: 'link' }] },
    ]);
    expect(result.current.referenceCount).toBe(2);

    act(() => result.current.toggle('content'));
    expect(result.current.tab).toBe('content');
    expect(result.current.unreadCount).toBe(0); // открытие гасит бейдж
  });

  it('DrawerPanel — controlled: рендерит content/links по prop tab', () => {
    const { rerender } = render(
      <DrawerPanel tab="content" items={[]} groups={[]} referenceCount={0} />,
    );
    expect(screen.getByTestId('drawer-content').textContent).toContain('пока ничего');
    rerender(<DrawerPanel tab="links" items={[]} groups={[]} referenceCount={0} />);
    expect(screen.getByTestId('drawer-links').textContent).toContain('в документе нет ссылок');
  });
});

describe('Drawers: SectionTabs (DOM-пины Reader-полки)', () => {
  it('табы + бейдж unread; клик открывает drawer, повторный закрывает', () => {
    render(<SectionTabs program={program} statics={statics} />);
    expect(screen.getByTestId('section-tabs')).toBeTruthy();
    expect(screen.getByTestId('tab-content-badge').textContent).toBe('1');
    expect(screen.getByTestId('tab-links-count').textContent).toBe('2');

    fireEvent.click(screen.getByTestId('tab-content'));
    expect(screen.getByTestId('drawer-content').querySelector('.tablecard')!.textContent).toContain('T');
    expect(screen.queryByTestId('tab-content-badge')).toBeNull();

    fireEvent.click(screen.getByTestId('tab-content'));
    expect(screen.queryByTestId('drawer-content')).toBeNull();

    fireEvent.click(screen.getByTestId('tab-links'));
    const rows = [...screen.getByTestId('drawer-links').querySelectorAll('[data-testid="link-row"]')];
    expect(rows).toHaveLength(2);
    expect(rows[0].querySelector('a')!.getAttribute('href')).toBe('https://a.example');
  });

  it('CSS-константы на месте (пины Reader.test/Chrome.test читают их из реэкспорта)', () => {
    expect(DRAWER_CSS).toContain('.tabs{display:flex;gap:8px;padding:8px 14px;background:var(--panel);border-top:1px solid var(--line)}');
    expect(Object.keys(TAB_ICONS)).toEqual(['content', 'sections', 'links']);
  });

  // fix-приёмка 2026-11-15 v4 (окончательные требования владельца): drawer —
  // fixed sheet ОТ НИЖНЕГО КРАЯ КАРТОЧКИ (+6px) ДО НИЗА ВЬЮПОРТА: панель всегда
  // занимает всё оставшееся место, контент скроллится ВНУТРИ (overflow-y:auto).
  // page-scroll запрещён (PAGE_SHELL html,body overflow:hidden), сцена не двигается.
  // v3 attached-sheet (absolute top:100% + max-height) удлиннял документ →
  // появлялась прокрутка страницы (живая приёмка bebe9f5) — под анти-пинами ниже.
  it('CSS: drawer — fixed sheet до низа вьюпорта; absolute/top:100%/max-height — анти-пины', () => {
    const rule = DRAWER_CSS.split('\n').find((l) => l.startsWith('.drawer{')) ?? '';
    expect(rule).toContain('position:fixed');
    expect(rule).toContain('left:0');
    expect(rule).toContain('right:0');
    expect(rule).toContain('bottom:0');
    expect(rule).toContain('overflow-y:auto');
    expect(rule).toContain('z-index:30');
    expect(rule).not.toContain('position:absolute');
    expect(rule).not.toContain('top:100%');
    expect(rule).not.toContain('max-height'); // высоту задают top(измеренный)/bottom
    expect(rule).not.toContain('margin-top'); // +6px живёт в measure(), не в CSS
  });

  it('CSS: drawer не центрирует содержимое — пустая полка печатает текст сверху', () => {
    const rule = DRAWER_CSS.split('\n').find((l) => l.startsWith('.drawer{')) ?? '';
    expect(rule).not.toMatch(/justify-content|align-items:\s*center/);
  });
});

/* ── fix-приёмка 2026-11-15 v4: fixed sheet (portal в body + измеренный top) + Esc ── */

describe('Drawers: fixed sheet — portal в body, top меряется от карточки', () => {
  /** полка внутри псевдо-карточки .app (тот же DOM, что рисует Chrome.tsx) */
  const renderInApp = (props: { tab?: 'content' | 'sections' | 'links' | null } = {}) =>
    render(
      <div className="app" data-testid="app-card">
        <SectionTabs program={prog3} statics={[]} {...props} />
      </div>,
    );

  it('открытый drawer — portal: ПРЯМОЙ ребёнок document.body, НЕ в дереве карточки', () => {
    const { container } = renderInApp({ tab: 'sections' });
    const drawer = screen.getByTestId('drawer-sections');
    expect(drawer.parentElement).toBe(document.body);
    // в DOM карточки panel не оставляет следов (в v3 он был absolute-ребёнком .app)
    expect(container.querySelector('.drawer')).toBeNull();
  });

  it('measure: inline top = низ полоски табов + 6px (getBoundingClientRect якоря .tabs)', () => {
    const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ bottom: 300 } as DOMRect);
    renderInApp({ tab: 'links' });
    expect(screen.getByTestId('drawer-links').style.top).toBe('306px');
    spy.mockRestore();
  });

  // fix-приёмка 2026-11-15 v5 (живая приёмка, скрин): карта опущена к нижнему
  // краю → старая клампа top = vh−140 ЗАКИДАЛА панель на полоску табов
  // («Контент/Главы/Ссылки», z 30) — закрыть/переключить полку было нельзя.
  // Новое правило: panel top строго rect(.tabs).bottom + 6, никакой верхней
  // клампы vh−140. Мало места — панель КОРОЧЕ (минимума высоты нет), контент
  // скроллится внутри; табы кликабельны ВСЕГДА.
  it('анти-пина vh−140: top = tabs.bottom + 6 ДАЖЕ когда под панелью < 140px', () => {
    // карточка у предела: полоска табов низом на 760 при вьюпорте 768 →
    // старая клампа дала бы vh−140 = 628 (панель НАКРЫВАЛА бы табы)
    const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ bottom: 760 } as DOMRect);
    renderInApp({ tab: 'links' });
    const drawer = screen.getByTestId('drawer-links');
    expect(drawer.style.top).toBe('766px');
    spy.mockRestore();
  });

  it('инвариант: панель НЕ накрывает .tabs (top ≥ rect(.tabs).bottom)', () => {
    // .app длиннее полоски (бордер/паддинги карточки): rect(.app).bottom = 500,
    // rect(.tabs).bottom = 440. Табы — последний ряд карточки, панель обязана
    // стартовать от НИХ (446px), а не от низа .app: ниже tab-строки = не перекрывает.
    const spy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        const bottom = this.classList.contains('app') ? 500 : this.classList.contains('tabs') ? 440 : 0;
        return { bottom } as DOMRect;
      });
    renderInApp({ tab: 'links' });
    const top = parseFloat(screen.getByTestId('drawer-links').style.top);
    expect(top).toBe(446);
    expect(top).toBeGreaterThanOrEqual(440); // табы (bottom 440) не под панелью
    spy.mockRestore();
  });

  it('jsdom-фолбэк: rect нули → top = 6px, без крэша', () => {
    renderInApp({ tab: 'sections' }); // реальных rect у jsdom нет → bottom=0
    const drawer = screen.getByTestId('drawer-sections');
    expect(drawer.style.top).toBe('6px');
  });

  it('anchor style-mutation (drag карчки: transform, на который RO не реагирует) → пересчёт top', async () => {
    let bottom = 300;
    const spy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(() => ({ bottom } as DOMRect));
    renderInApp({ tab: 'sections' });
    const drawer = screen.getByTestId('drawer-sections');
    expect(drawer.style.top).toBe('306px');
    // drag = transform на .app (style-атрибут) → MutationObserver + rAF-дебаунс
    bottom = 500;
    screen.getByTestId('app-card').style.transform = 'translateY(200px)';
    await act(async () => {
      await new Promise((r) => setTimeout(r, 80)); // MO-микротask + кадр rAF
    });
    expect(drawer.style.top).toBe('506px');
    spy.mockRestore();
  });

  it('unmount/close → drawer убирается из body; cleanup RO/MO/rAF не крэшит', () => {
    const { unmount } = renderInApp({ tab: 'sections' });
    expect(document.querySelector('body > .drawer')).not.toBeNull();
    expect(() => unmount()).not.toThrow();
    expect(document.querySelector('body > .drawer')).toBeNull();
  });

  it('tab=null → drawer нет ни в дереве, ни в body', () => {
    render(<SectionTabs program={prog3} statics={[]} tab={null} />);
    expect(document.querySelector('.drawer')).toBeNull();
  });

  it('Esc закрывает drawer: внутреннее состояние — схлопывается, controlled — onTabChange(null)', () => {
    const inner = render(<SectionTabs program={prog3} statics={[]} />);
    fireEvent.click(screen.getByTestId('tab-content'));
    expect(screen.getByTestId('drawer-content')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('drawer-content')).toBeNull();
    inner.unmount();

    const onTabChange = vi.fn();
    render(<SectionTabs program={prog3} statics={[]} tab="sections" onTabChange={onTabChange} />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onTabChange).toHaveBeenCalledWith(null);
  });

  it('Esc при открытом drawer НЕ глотается, если ничего не открыто — без listener-утечек', () => {
    const onTabChange = vi.fn();
    render(<SectionTabs program={prog3} statics={[]} tab={null} onTabChange={onTabChange} />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onTabChange).not.toHaveBeenCalled();
  });
});

/* ─── приёмка 2026-11-15: redizайн таба «Ссылки» — одна строка = одна ссылка ─── */

describe('Drawers: «Ссылки» — redizайн строки (приёмка 2026-11-15)', () => {
  /** четыре кейса в двух секциях: обычный link, автолинк, относительный url, image */
  const refs: Reference[] = [
    { url: 'https://a.example/page', title: 'Эй', kind: 'link', sectionIdx: 0 },
    { url: 'https://b.example/x', title: 'https://b.example/x', kind: 'link', sectionIdx: 0 },
    { url: 'image.png', title: 'diagram', kind: 'image', sectionIdx: 1 },
    { url: 'mailto:a@b.dev', title: 'Почта', kind: 'link', sectionIdx: 1 },
  ];
  const progLinks: ReadingProgram = {
    sections: [
      { heading: 'Альфа', level: 1, break: true, blocks: [] },
      { heading: 'Бета', level: 1, break: true, blocks: [] },
    ],
    references: refs,
    meta: { title: 't', wordCount: 0 },
  };
  const openLinksTab = () => {
    render(<SectionTabs program={progLinks} statics={[]} />);
    fireEvent.click(screen.getByTestId('tab-links'));
    return screen.getByTestId('drawer-links');
  };

  it('строка: иконка + анкор + url в ОДНОЙ строке; анкор http(s)/mailto — <a> в новую вкладку', () => {
    const drawer = openLinksTab();
    const rows = [...drawer.querySelectorAll<HTMLElement>('[data-testid="link-row"]')];
    expect(rows).toHaveLength(4);
    const r0 = rows[0];
    // row layout — горизонтальный flex (одна строка), а не прежняя колонка
    const rowRule = DRAWER_CSS.split('\n').find((l) => l.startsWith('.link-row{')) ?? '';
    expect(rowRule).toContain('display:flex');
    expect(rowRule).not.toContain('flex-direction:column');
    expect(r0.querySelector('svg.lk-ico')).toBeTruthy();
    const a = r0.querySelector('a.lk-anchor')!;
    expect(a.textContent).toBe('Эй');
    expect(a.getAttribute('href')).toBe('https://a.example/page');
    expect(a.getAttribute('target')).toBe('_blank');
    expect(a.getAttribute('rel')).toBe('noopener noreferrer');
    expect(r0.querySelector('span.lk-url')?.textContent).toBe('https://a.example/page');
  });

  it('иконки различают kind: link (link-2) vs image (image)', () => {
    const drawer = openLinksTab();
    const rows = [...drawer.querySelectorAll<HTMLElement>('[data-testid="link-row"]')];
    const d0 = rows[0].querySelector('path')!.getAttribute('d');
    const d2 = rows[2].querySelector('path')!.getAttribute('d');
    expect(d0).toBe(LINK_ICONS.link);
    expect(d2).toBe(LINK_ICONS.image);
    expect(LINK_ICONS.image).not.toBe(LINK_ICONS.link);
  });

  it('автолинк (анкор===url): url-хвост НЕ дублируется', () => {
    const drawer = openLinksTab();
    const auto = drawer.querySelectorAll<HTMLElement>('[data-testid="link-row"]')[1];
    expect(auto.querySelector('a.lk-anchor')?.textContent).toBe('https://b.example/x');
    expect(auto.querySelector('span.lk-url')).toBeNull();
  });

  it('относительный url — НЕ <a> (не кликается), с tooltip «недоступен»; url-хвост показан', () => {
    const drawer = openLinksTab();
    const rel = drawer.querySelectorAll<HTMLElement>('[data-testid="link-row"]')[2];
    expect(rel.querySelector('a')).toBeNull();
    const span = rel.querySelector('span.lk-anchor')!;
    expect(span.textContent).toBe('diagram');
    expect(span.getAttribute('title')).toContain('недоступен');
    expect(rel.querySelector('span.lk-url')?.textContent).toBe('image.png');
  });

  it('mailto — кликабельная ссылка (<a href="mailto:...")', () => {
    const drawer = openLinksTab();
    const mail = drawer.querySelectorAll<HTMLElement>('[data-testid="link-row"]')[3];
    expect(mail.querySelector('a.lk-anchor')?.getAttribute('href')).toBe('mailto:a@b.dev');
  });

  it('группы: заголовки секций над строками, порядок документный', () => {
    const drawer = openLinksTab();
    const heads = [...drawer.querySelectorAll('.drawer-group')].map((h) => h.textContent);
    expect(heads).toEqual(['§ Альфа', '§ Бета']);
  });

  it('embedded (onOpenUrl передан): клик = onOpenUrl(url), <a target> НЕ создаётся', () => {
    const onOpenUrl = vi.fn();
    render(
      <SectionTabs program={progLinks} statics={[]} tab="links" onOpenUrl={onOpenUrl} />,
    );
    const drawer = screen.getByTestId('drawer-links');
    expect(drawer.querySelector('a[target]')).toBeNull(); // никаких <a> вообще
    const rows = [...drawer.querySelectorAll<HTMLElement>('[data-testid="link-row"]')];
    fireEvent.click(rows[0].querySelector('[data-testid="link-anchor"]')!);
    expect(onOpenUrl).toHaveBeenCalledWith('https://a.example/page');
    // относительный путь недоступен и в embedded: не кнопка, onOpenUrl не дёргается
    const relBtn = rows[2].querySelector('[data-testid="link-anchor"]');
    expect(relBtn?.tagName).not.toBe('BUTTON');
    if (relBtn) fireEvent.click(relBtn);
    expect(onOpenUrl).toHaveBeenCalledTimes(1);
  });

  it('CSS redizайна: анкор normal-weight ≤55% ellipsis, url mono --dim, hover строки — panel', () => {
    const anchor = DRAWER_CSS.split('\n').find((l) => l.includes('.lk-anchor{')) ?? '';
    expect(anchor).toContain('max-width:55%');
    expect(anchor).toContain('text-overflow:ellipsis');
    expect(anchor).not.toMatch(/font-weight:(bold|[5-9]00)/);
    const url = DRAWER_CSS.split('\n').find((l) => l.includes('.lk-url{')) ?? '';
    expect(url).toMatch(/font:\s*11px/);
    expect(url).toContain('ui-monospace');
    expect(DRAWER_CSS).toContain('.link-row:hover{background:var(--panel)}');
    // разделитель — под заголовком группы, а НЕ под каждой ссылкой
    const group = DRAWER_CSS.split('\n').find((l) => l.startsWith('.drawer-group{')) ?? '';
    expect(group).toContain('border-bottom:1px solid var(--line)');
    expect(DRAWER_CSS).not.toMatch(/\.link-row\{[^}]*border-bottom/);
  });
});

/* ─────────────── приёмка 2026-11-14 B: таб «Главы» ──────────────────────── */

/** три секции: преамбула (heading null), Альфа (1 слово + static), Бета (пустая) */
const prog3: ReadingProgram = {
  sections: [
    { heading: null, level: 1, break: false, blocks: [{ kind: 'words', words: [{ text: 'intro', pauseAfter: 1 }] }] },
    {
      heading: 'Альфа',
      level: 1,
      break: true,
      blocks: [
        { kind: 'words', words: [{ text: 'раз', pauseAfter: 1 }, { text: 'два', pauseAfter: 1 }] },
        { kind: 'static', html: '<table><tr><td>T</td></tr></table>' },
      ],
    },
    { heading: 'Бета', level: 1, break: true, blocks: [] },
  ],
  references: [],
  meta: { title: 't', wordCount: 3 },
};

describe('Drawers: таб «Главы» (приёмка B)', () => {
  it('DOM-порядок табов: Контент | Главы | Ссылки', () => {
    render(<SectionTabs program={prog3} statics={[]} />);
    const ids = [...screen.getByTestId('section-tabs').querySelectorAll('button')].map((b) => b.getAttribute('data-testid'));
    expect(ids).toEqual(['tab-content', 'tab-sections', 'tab-links']);
  });

  it('список секций: «§ N — заголовок», «Начало» для преамбулы, число слов, break-секции включены', () => {
    render(<SectionTabs program={prog3} statics={[]} activeSection={1} onJumpSection={() => {}} />);
    fireEvent.click(screen.getByTestId('tab-sections'));
    const drawer = screen.getByTestId('drawer-sections');
    const rows = [...drawer.querySelectorAll('[data-testid="section-row"]')];
    expect(rows).toHaveLength(3);
    expect(rows[0].textContent).toContain('§ 1 — Начало');
    expect(rows[0].textContent).toContain('1 сл.');
    expect(rows[1].textContent).toContain('§ 2 — Альфа');
    expect(rows[1].textContent).toContain('2 сл.'); // static в счёт не входит
    expect(rows[2].textContent).toContain('§ 3 — Бета');
    expect(rows[2].textContent).toContain('0 сл.');
    // состояния: прочитанная (< активной) — ✓, активная — ▶, будущая — пусто
    expect(rows[0].getAttribute('data-state')).toBe('read');
    expect(rows[0].querySelector('.mark')!.textContent).toBe('✓');
    expect(rows[1].getAttribute('data-state')).toBe('active');
    expect(rows[1].querySelector('.mark')!.textContent).toBe('▶');
    expect(rows[2].getAttribute('data-state')).toBe('todo');
    expect(rows[2].querySelector('.mark')!.textContent).toBe('');
  });

  it('без позиции сеанса (idle) — ни одна глава не активна и не прочитана', () => {
    render(<SectionTabs program={prog3} statics={[]} />);
    fireEvent.click(screen.getByTestId('tab-sections'));
    const states = [...screen.getByTestId('drawer-sections').querySelectorAll('.section-row')].map((r) => r.getAttribute('data-state'));
    expect(states).toEqual(['todo', 'todo', 'todo']);
  });

  it('клик по главе дёргает onJumpSection(i); таб НЕ копит unread-бейдж', () => {
    const jump = vi.fn();
    render(<SectionTabs program={prog3} statics={[]} activeSection={0} onJumpSection={jump} />);
    fireEvent.click(screen.getByTestId('tab-sections'));
    const rows = [...screen.getByTestId('drawer-sections').querySelectorAll('[data-testid="section-row"]')];
    fireEvent.click(rows[2]);
    expect(jump).toHaveBeenCalledWith(2);
    expect(screen.queryByTestId('tab-sections-badge')).toBeNull();
  });
});

/* ─────────── приёмка 2026-11-14 C: controlled-таб (переживает Session) ─────────── */

describe('Drawers: controlled-таб (приёмка C)', () => {
  it('tab из props: drawer открыт без клика, клик пишет в onTabChange, не внутрь', () => {
    const onTabChange = vi.fn();
    render(<SectionTabs program={prog3} statics={[]} tab="links" onTabChange={onTabChange} />);
    expect(screen.getByTestId('drawer-links')).toBeTruthy(); // открыт силой владельца
    fireEvent.click(screen.getByTestId('tab-sections'));
    expect(onTabChange).toHaveBeenCalledWith('sections');
    // props не сменился — drawer всё ещё «Ссылки» (single source of truth — владелец)
    expect(screen.getByTestId('drawer-links')).toBeTruthy();
    fireEvent.click(screen.getByTestId('tab-links'));
    expect(onTabChange).toHaveBeenLastCalledWith(null);
  });

  it('без props — внутреннее состояние (обратная совместимость)', () => {
    render(<SectionTabs program={prog3} statics={[]} />);
    expect(screen.queryByTestId('drawer-content')).toBeNull();
    fireEvent.click(screen.getByTestId('tab-content'));
    expect(screen.getByTestId('drawer-content')).toBeTruthy();
  });
});
