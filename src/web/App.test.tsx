import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { App, PAGE_SHELL_CSS } from './App.tsx';
import { readHref } from './Recents.tsx';
import type { FetchImpl } from './api.ts';

/**
 * Роутер-обвязка App: #/read?file=… → Reader, иначе Recents (task 7; страницы
 * настоящие с tasks 11–12 — здесь проверяется только маршрут и что он доезжает
 * до пропсов страницы).
 *
 * fetch глушится висящим навечно промисом: настоящий Reader начинает файл-цикл
 * на mount, а здесь нужен лишь факт маршрута. Висящий промис = стабильный
 * «загрузка»-стейт: ни сети, ни act-предупреждений от позднего setState.
 */

beforeEach(() => {
  vi.stubGlobal('fetch', () => new Promise<Response>(() => {}));
  window.history.replaceState(null, '', '/');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('App router', () => {
  it('пустой hash → Recents', () => {
    render(<App />);
    expect(screen.getByTestId('recents')).toBeTruthy();
    expect(screen.queryByTestId('reader')).toBeNull();
  });

  it('#/read?file=… → Reader с декодированным путём', () => {
    const file = 'C:\\docs\\файл 1.md';
    window.history.replaceState(null, '', '/#/read?file=' + encodeURIComponent(file) + '&wpm=500');
    render(<App />);
    const reader = screen.getByTestId('reader');
    expect(reader.getAttribute('data-file')).toBe(file);
    expect(reader.getAttribute('data-wpm')).toBe('500');
    expect(screen.queryByTestId('recents')).toBeNull();
  });

  it('#/read?file=…&adapt=1 → Reader получает вариант (data-adapt)', () => {
    const file = 'C:\\docs\\spec.md';
    window.history.replaceState(
      null,
      '',
      '/#/read?file=' + encodeURIComponent(file) + '&adapt=1',
    );
    render(<App />);
    const reader = screen.getByTestId('reader');
    expect(reader.getAttribute('data-adapt')).toBe('1');
  });

  it('смена hash после монтирования перерисовывает маршрут', () => {
    render(<App />);
    // jsdom сам не рассылает hashchange-и предсказуемо — ведём себя как браузер:
    // навигация через replaceState + событие вручную, всё под act().
    const go = (href: string) =>
      act(() => {
        window.history.replaceState(null, '', href);
        window.dispatchEvent(new Event('hashchange'));
      });
    go('/#/read?file=b.md');
    expect(screen.getByTestId('reader').getAttribute('data-file')).toBe('b.md');
    go('/#/');
    expect(screen.getByTestId('recents')).toBeTruthy();
  });

  it('ссылка строки Recents доезжает до Reader (сквозной контракт экрана)', async () => {
    const file = 'C:\\docs\\отчёт.md';
    const fetchImpl: FetchImpl = async () =>
      ({
        status: 200,
        json: async () => [{ path: file, mtimeMs: 1, lastOpened: Date.now() }],
      }) as unknown as Response;
    vi.stubGlobal('fetch', fetchImpl);

    render(<App />);
    for (let i = 0; i < 6; i++) await act(async () => {});
    const href = screen.getByTestId('recent-item').getAttribute('href')!;
    expect(href).toBe(readHref(file));

    act(() => {
      window.history.replaceState(null, '', '/' + href);
      window.dispatchEvent(new Event('hashchange'));
    });
    expect(screen.getByTestId('reader').getAttribute('data-file')).toBe(file);
  });

  it('#/library → Library (ни Recents, ни Reader)', () => {
    window.history.replaceState(null, '', '/#/library');
    render(<App />);
    expect(screen.getByTestId('library')).toBeTruthy();
    expect(screen.queryByTestId('recents')).toBeNull();
    expect(screen.queryByTestId('reader')).toBeNull();
  });

  it('#/library с хвостом-параметрами и без ведущего слэша — тот же роут; #/libraryx — нет', () => {
    window.history.replaceState(null, '', '/#/library?x=1');
    render(<App />);
    expect(screen.getByTestId('library')).toBeTruthy();
    cleanup();

    window.history.replaceState(null, '', '/#/libraryx');
    render(<App />);
    expect(screen.queryByTestId('library')).toBeNull();
    expect(screen.getByTestId('recents')).toBeTruthy();
  });

  it('ход #/library → #/read?file=… → #/ без битых состояний', () => {
    render(<App />);
    const go = (href: string) =>
      act(() => {
        window.history.replaceState(null, '', href);
        window.dispatchEvent(new Event('hashchange'));
      });
    go('/#/library');
    expect(screen.getByTestId('library')).toBeTruthy();
    go('/#/read?file=a.md');
    expect(screen.getByTestId('reader')).toBeTruthy();
    expect(screen.queryByTestId('library')).toBeNull();
    go('/#/');
    expect(screen.getByTestId('recents')).toBeTruthy();
  });
});

describe('PAGE_SHELL_CSS — дизайн-истина prototype-v6', () => {
  const PROTO = fs.readFileSync(path.resolve('docs/design/prototype-v6.html'), 'utf8');

  /** вырезать из макета блок `<selector>{…}` целиком (приём Chrome.test) */
  const protoRule = (selector: string): string => {
    const from = PROTO.indexOf(selector + '{');
    expect(from, `prototype-v6: нет правила ${selector}`).toBeGreaterThan(-1);
    return PROTO.slice(from, PROTO.indexOf('}', from) + 1);
  };

  it('body/* — правила макета перенесены подстрочно', () => {
    for (const selector of ['*', 'body']) {
      expect(PAGE_SHELL_CSS, selector).toContain(protoRule(selector));
    }
    // фон окна тёмный, а не дефолтный белый: без этого карточки светят рамкой
    expect(protoRule('body')).toContain('background:#07080a');
  });

  it('страница НЕ скроллится никогда (требование владельца 2026-11-15 v4)', () => {
    // fixed-drawer (Drawers.tsx, portal в body) длиннее вьюпорта — document-скролл
    // должен быть отключён на уровне shell: панель стоит fixed, контент скроллится
    // ВНУТРИ неё (overflow-y:auto в DRAWER_CSS). Отдельное правило, а не правка
    // body-строки: дизайн-истина prototype-v6 сверяется подстрочно выше.
    expect(PAGE_SHELL_CSS).toContain('html,body{overflow:hidden}');
  });

  it('shell CSS живёт в <style data-shell> на любом маршруте', () => {
    render(<App />);
    const style = document.querySelector('style[data-shell]');
    expect(style?.textContent).toContain('background:#07080a');
  });

  it('шрифты spec §10: <style data-fonts> с @font-face инлайнится до shell (до первого кадра)', () => {
    render(<App />);
    const fonts = document.querySelector('style[data-fonts]');
    expect(fonts?.textContent).toContain("@font-face");
    expect(fonts?.textContent).toContain("'IBM Plex Mono'");
    // порядок в DOM: data-fonts обязан предшествовать data-shell
    const styles = [...document.querySelectorAll('style[data-fonts],style[data-shell]')];
    expect(styles.map((s) => s.getAttribute('data-fonts') !== null ? 'fonts' : 'shell')).toEqual(['fonts', 'shell']);
  });
});
