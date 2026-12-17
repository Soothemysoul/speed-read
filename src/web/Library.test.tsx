import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LIBRARY_CSS,
  Library,
  formatAdded,
  isLibraryHash,
  libraryReadHref,
} from './Library.tsx';
import type { FetchImpl, LibraryItem, PostFetchImpl } from './api.ts';

/**
 * Library.tsx — экран «Библиотека для быстрого чтения» (#/library).
 * GET /api/library (items, сортировка addedAt desc — на сервере), grouping by
 * project, kind-чипы, ✕ → DELETE + локальный рефреш, пустое/ошибка-ветки.
 * fetch мокируется инъекцией пропсов (стиль api.ts / Recents.test).
 */

const fakeRes = (body: unknown, status = 200): Response =>
  ({ status, json: async () => body }) as unknown as Response;

const iso = (y: number, mo: number, d: number, h: number, mi: number): string =>
  new Date(y, mo - 1, d, h, mi).toISOString(); // локальные компоненты → вывод formatAdded детерминирован по TZ

const ITEMS: LibraryItem[] = [
  { id: 'a1', title: 'Ответ про ORP', kind: 'answer', project: 'speed-read', path: 'C:\\inbox\\orp.md', addedAt: iso(2026, 11, 17, 9, 5) },
  { id: 's1', title: 'Спека библиотеки', kind: 'spec', project: 'speed-read', path: '/srv/spec/library.md', addedAt: iso(2026, 11, 16, 18, 40) },
  { id: 'd1', title: 'Отчёт за квартал', kind: 'doc', project: 'lab', path: 'D:\\отчёт.md', addedAt: iso(2026, 11, 15, 12, 0) },
];

function setup(items: LibraryItem[] | null = ITEMS) {
  const get: FetchImpl = vi.fn(async () =>
    items === null ? fakeRes({ error: 'no_library' }, 404) : fakeRes({ items }),
  );
  const del: PostFetchImpl = vi.fn(async () => fakeRes({ ok: true }));
  render(<Library fetchImpl={get} removeFetchImpl={del} />);
  return { get, del };
}

async function settle(times = 6): Promise<void> {
  for (let i = 0; i < times; i++) await act(async () => {});
}

beforeEach(() => {
  window.location.hash = '';
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  window.location.hash = '';
});

describe('isLibraryHash — разбор маршрута', () => {
  it('#/library и #/library?... → true; #/libraryx, #/read, пустой → false', () => {
    expect(isLibraryHash('#/library')).toBe(true);
    expect(isLibraryHash('#/library?x=1')).toBe(true);
    expect(isLibraryHash('/library')).toBe(true);
    expect(isLibraryHash('#/libraryx')).toBe(false);
    expect(isLibraryHash('#/read?file=a.md')).toBe(false);
    expect(isLibraryHash('')).toBe(false);
  });
});

describe('libraryReadHref — ссылка чтения из строки', () => {
  it('адаптированный вариант: #/read?file=<enc(path)>&adapt=1', () => {
    const p = 'C:\\docs\\файл 1.md';
    expect(libraryReadHref(p)).toBe('#/read?file=' + encodeURIComponent(p) + '&adapt=1');
  });
  it('adapt:false — читать как есть, без &adapt=1', () => {
    const p = 'C:\\docs\\готово.md';
    expect(libraryReadHref(p, false)).toBe('#/read?file=' + encodeURIComponent(p));
  });
  it('adapt=undefined (легаси) — считаем true, &adapt=1 на месте', () => {
    const p = 'C:\\docs\\легаси.md';
    expect(libraryReadHref(p, undefined)).toBe('#/read?file=' + encodeURIComponent(p) + '&adapt=1');
  });
});

describe('formatAdded — «дд.мм чч:мм»', () => {
  it('локальные-components даты', () => {
    expect(formatAdded(iso(2026, 11, 7, 8, 3))).toBe('07.11 08:03');
  });
  it('битая дата → «—», страница не падает', () => {
    expect(formatAdded('не дата')).toBe('—');
  });
});

describe('Library: список и группировка', () => {
  it('GET /api/library на mount; строки: kind-иконка, title, дата', async () => {
    const { get } = setup();
    await settle();
    expect(String((get as unknown as { mock: { calls: string[][] } }).mock.calls[0][0])).toBe('/api/library');

    const rows = screen.getAllByTestId('lib-item');
    expect(rows).toHaveLength(3);
    expect(rows[0].textContent).toContain('💬');
    expect(rows[0].textContent).toContain('Ответ про ORP');
    expect(rows[0].textContent).toContain('17.11 09:05');
    expect(screen.getAllByTestId('lib-item')[1].textContent).toContain('📐');
    expect(screen.getAllByTestId('lib-item')[2].textContent).toContain('📄');
  });

  it('группы по project: заголовок — имя + счётчик, порядок — первое вхождение', async () => {
    setup();
    await settle();
    const groups = screen.getAllByTestId('lib-group');
    expect(groups).toHaveLength(2);
    expect(groups[0].getAttribute('data-project')).toBe('speed-read');
    expect(groups[0].querySelector('.lib-ghead')?.textContent).toContain('speed-read');
    expect(groups[0].querySelector('.lib-ghead')?.textContent).toContain('2');
    expect(groups[1].getAttribute('data-project')).toBe('lab');
    expect(groups[1].querySelector('.lib-ghead')?.textContent).toContain('1');
  });

  it('строка — <a> с href на чтение (adapt=1), полный путь в title', async () => {
    setup();
    await settle();
    const row = screen.getAllByTestId('lib-item')[0];
    expect(row.tagName).toBe('A');
    expect(row.getAttribute('href')).toBe(libraryReadHref(ITEMS[0].path));
    expect(row.getAttribute('title')).toBe(ITEMS[0].path);
  });
});

describe('Library: флаг adapt (редизайн 5.1 §1)', () => {
  const base = ITEMS[0];
  it('adapt:false → href БЕЗ adapt=1, бейджа «авто-адаптация» нет', async () => {
    setup([{ ...base, adapt: false }]);
    await settle();
    const row = screen.getByTestId('lib-item');
    expect(row.getAttribute('href')).toBe('#/read?file=' + encodeURIComponent(base.path));
    expect(row.getAttribute('href')).not.toContain('adapt');
    expect(row.textContent).not.toContain('авто-адаптация');
  });

  it('легаси без поля → href С adapt=1, бейдж «✨ авто-адаптация» есть', async () => {
    const legacy: Partial<LibraryItem> = { ...base };
    delete legacy.adapt;
    setup([legacy as LibraryItem]);
    await settle();
    const row = screen.getByTestId('lib-item');
    expect(row.getAttribute('href')).toContain('adapt=1');
    const badge = screen.getByTestId('lib-adapt-a1');
    expect(badge.textContent).toBe('✨ авто-адаптация');
  });

  it('adapt:true → бейдж есть; в одном списке false-строка без бейджа', async () => {
    setup([
      { ...base, adapt: true },
      { ...ITEMS[1], adapt: false },
    ]);
    await settle();
    expect(screen.getByTestId('lib-adapt-a1')).toBeTruthy();
    expect(screen.queryByTestId('lib-adapt-s1')).toBeNull();
  });
});

describe('Library: ✕ → DELETE + локальный рефреш', () => {
  it('клик ✕ → DELETE /api/library/<id>, строка исчезает без повторного GET; пустая группа исчезает', async () => {
    const { get, del } = setup();
    await settle();
    fireEvent.click(screen.getByTestId('lib-remove-d1'));
    await settle();
    expect(String((del as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0][0])).toBe(
      '/api/library/d1',
    );
    expect(screen.queryAllByTestId('lib-item')).toHaveLength(2);
    expect(screen.getAllByTestId('lib-group')).toHaveLength(1); // lab-группа пуста → заголовок убран
    expect(get).toHaveBeenCalledTimes(1); // локальный рефреш, не полный reload
  });

  it('DELETE отказ (404/сеть → false) → строка остаётся, список перечитан с сервера', async () => {
    const get: FetchImpl = vi.fn(async () => fakeRes({ items: ITEMS }));
    const del: PostFetchImpl = vi.fn(async () => fakeRes({ error: 'not_found' }, 404));
    render(<Library fetchImpl={get} removeFetchImpl={del} />);
    await settle();
    fireEvent.click(screen.getByTestId('lib-remove-a1'));
    await settle();
    expect(screen.getAllByTestId('lib-item')).toHaveLength(3);
    expect(get).toHaveBeenCalledTimes(2); // ре-sync при отказе
  });

  it('двойной клик по ✕ одного элемента не плодит параллельных DELETE', async () => {
    let resolve!: (r: Response) => void;
    const del: PostFetchImpl = vi.fn(() => new Promise<Response>((r) => (resolve = r)));
    render(<Library fetchImpl={vi.fn(async () => fakeRes({ items: ITEMS }))} removeFetchImpl={del} />);
    await settle();
    fireEvent.click(screen.getByTestId('lib-remove-a1'));
    fireEvent.click(screen.getByTestId('lib-remove-a1'));
    await settle();
    expect(del).toHaveBeenCalledTimes(1);
    resolve(fakeRes({ ok: true }));
    await settle();
  });
});

describe('Library: фильтр-чипы kind', () => {
  it('Все → все строки; активный чип помечен (aria-pressed + класс on)', async () => {
    setup();
    await settle();
    const all = screen.getByTestId('lib-filter-all');
    expect(all.getAttribute('aria-pressed')).toBe('true');
    expect(all.className).toContain('on');
    expect(screen.getAllByTestId('lib-item')).toHaveLength(3);
  });

  it('клик «Спеки» → только spec-строки, счётчик группы пересчитан', async () => {
    setup();
    await settle();
    fireEvent.click(screen.getByTestId('lib-filter-spec'));
    await settle();
    const rows = screen.getAllByTestId('lib-item');
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain('Спека библиотеки');
    expect(screen.getByTestId('lib-filter-spec').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getAllByTestId('lib-group')).toHaveLength(1);
    expect(screen.getByTestId('lib-group').querySelector('.lib-ghead')?.textContent).toContain('1');
  });

  it('фильтр без попаданий → дружелюбный empty-state, чипы остаются', async () => {
    setup([{ id: 'a1', title: 'Ответ', kind: 'answer', project: 'p', path: 'a.md', addedAt: iso(2026, 11, 17, 9, 5) }]);
    await settle();
    fireEvent.click(screen.getByTestId('lib-filter-doc'));
    await settle();
    expect(screen.queryAllByTestId('lib-item')).toHaveLength(0);
    const hint = screen.getByTestId('lib-filter-empty');
    expect(hint.textContent).toContain('Нет документов этого типа');
    expect(screen.getByTestId('lib-filter-doc')).toBeTruthy();
  });
});

describe('Library: пусто и ошибка', () => {
  it('items:[] → «Библиотека пуста» + пример команды (monospace)', async () => {
    setup([]);
    await settle();
    const empty = screen.getByTestId('lib-empty');
    expect(empty.textContent).toContain('Библиотека пуста');
    expect(empty.querySelector('code')?.textContent).toBe('sr inbox push ответ.md --kind answer --requested --no-open');
  });

  it('404 → error-state с причиной и кнопкой «повторить»', async () => {
    setup(null);
    await settle();
    expect(screen.getByTestId('lib-error').textContent).toContain('библиотека не найдена');
    expect(screen.getByTestId('lib-retry')).toBeTruthy();
  });

  it('неизвестный код показывается как есть (не проглатываем)', async () => {
    render(
      <Library fetchImpl={vi.fn(async () => fakeRes({ error: 'exploded' }, 500))} removeFetchImpl={vi.fn()} />,
    );
    await settle();
    expect(screen.getByTestId('lib-error').textContent).toContain('exploded');
  });

  it('«повторить» → повторный GET; успех сменяет error-state списком', async () => {
    let first = true;
    const get: FetchImpl = vi.fn(async () => {
      if (first) {
        first = false;
        return fakeRes({ error: 'no_library' }, 404);
      }
      return fakeRes({ items: ITEMS });
    });
    render(<Library fetchImpl={get} removeFetchImpl={vi.fn(async () => fakeRes({ ok: true }))} />);
    await settle();
    expect(screen.getByTestId('lib-error')).toBeTruthy();
    fireEvent.click(screen.getByTestId('lib-retry'));
    await settle();
    expect(screen.getAllByTestId('lib-item')).toHaveLength(3);
    expect(screen.queryByTestId('lib-error')).toBeNull();
  });
});

describe('Library: CSS/инварианты', () => {
  it('style[data-library] в DOM; список скроллится внутри, страница — нет', async () => {
    setup();
    await settle();
    const style = document.querySelector('style[data-library]');
    expect(style).toBeTruthy();
    // фиксированная область: root ограничен по высоте, скролл — только у .lib-scroll
    expect(LIBRARY_CSS).toContain('max-height:calc(100vh');
    expect(LIBRARY_CSS).toContain('.lib-scroll{flex:1;min-height:0;overflow-y:auto');
    expect(LIBRARY_CSS).toContain('var(--panel)');
    expect(LIBRARY_CSS).toContain('prefers-reduced-motion');
  });

  it('токены ширины — та же переменная --appw, что у Recents/Chrome', async () => {
    setup();
    await settle();
    const root = screen.getByTestId('library');
    expect(LIBRARY_CSS).toContain('.library{width:min(92vw,var(--appw,900px))');
    expect(String(root.style.getPropertyValue('--appw'))).toMatch(/^\d+px$/);
  });
});
