import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RECENTS_CSS, Recents, readHref, relTime } from './Recents.tsx';
import { humanAgo } from '../cli/index.ts';
import type { FetchImpl } from './api.ts';
import type { RecentEntry } from '../server/app.ts';

/**
 * Recents.tsx — домашний экран #/ (task 12, spec §5 «Недавние файлы»).
 *
 * Список из GET /api/recent (path + lastOpened, humanized), клик → ссылка
 * '#/read?file=…' (имена параметров — общие с CLI через routes.ts), пустой
 * экран — подсказка «запусти `sr файл.md` в терминале Orca», кнопка «Обновить».
 *
 * humanAgo живёт в CLI (src/cli/index.ts), но ТЯНУТЬ его в бандл SPA нельзя
 * (commander + node:fs), поэтому в Recents своя relTime, а тест ниже сковывает
 * обе реализации строка-в-строку — разъехаться они могут только красным CI.
 */

const fakeRes = (body: unknown, status = 200): Response =>
  ({ status, json: async () => body }) as unknown as Response;

const NOW = Date.UTC(2026, 10, 9, 12, 0, 0); // 2026-11-09T12:00:00Z
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

const ROWS: RecentEntry[] = [
  { path: 'C:\\docs\\guide.md', mtimeMs: NOW - MIN, lastOpened: NOW - 2 * MIN },
  { path: '/var/папки/отчёт.markdown', mtimeMs: NOW - HOUR, lastOpened: NOW - 3 * HOUR },
  { path: '/tmp/old.md', mtimeMs: NOW - 40 * DAY, lastOpened: NOW - 40 * DAY },
];

function api(fetchImpl: FetchImpl) {
  return { fetchImpl, calls: () => (fetchImpl as unknown as { mock: { calls: unknown[][] } }).mock.calls };
}

function recents(result: { ok: true; data: RecentEntry[] } | { ok: false; status: number; code: string }) {
  const fetchImpl: FetchImpl = vi.fn(async () =>
    result.ok ? fakeRes(result.data) : fakeRes({ error: result.code }, result.status),
  );
  const view = render(<Recents fetchImpl={fetchImpl} />);
  return { ...view, fetchImpl };
}

async function settle(times = 6): Promise<void> {
  for (let i = 0; i < times; i++) await act(async () => {});
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  window.location.hash = '';
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.location.hash = '';
});

describe('relTime — humanize давности', () => {
  it('только что / мин / ч / дн, а дальше — дата', () => {
    expect(relTime(NOW - 5_000, NOW)).toBe('только что');
    expect(relTime(NOW - 59_000, NOW)).toBe('только что'); // 59 с — ещё «только что»
    expect(relTime(NOW - MIN, NOW)).toBe('1 мин назад');
    expect(relTime(NOW - 59 * MIN, NOW)).toBe('59 мин назад');
    expect(relTime(NOW - 61 * MIN, NOW)).toBe('1 ч назад');
    expect(relTime(NOW - 25 * HOUR, NOW)).toBe('1 дн назад');
    expect(relTime(NOW - 7 * DAY, NOW)).toBe('7 дн назад');
    expect(relTime(NOW - 9 * DAY, NOW)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  });

  it('будущее/ноль не дают отрицательных значений', () => {
    expect(relTime(NOW + MIN, NOW)).toBe('только что');
    expect(relTime(NOW, NOW)).toBe('только что');
  });

  it('СКОВАН с CLI humanAgo (один текст на «sr --list» и на SPA)', () => {
    for (const ago of [0, 59_000, MIN, 59 * MIN + 30_000, HOUR, 23 * HOUR + 59 * MIN, DAY, 7 * DAY, 8 * DAY, 400 * DAY]) {
      expect(relTime(NOW - ago, NOW), `ago=${ago}`).toBe(humanAgo(NOW - ago, NOW));
    }
  });
});

describe('readHref — ссылка на чтение', () => {
  it('PROCENT-кодирует путь (Windows-пробелы и кириллица)', () => {
    const p = 'C:\\docs\\файл 1.md';
    expect(readHref(p)).toBe('#/read?file=' + encodeURIComponent(p));
  });

  it('href разворачивается обратно в маршрут тем же parseHash, что и CLI-ссылка', async () => {
    const { parseHash } = await import('../shared/routes.ts');
    const p = '/var/папки/отчёт.md';
    const hash = readHref(p).replace(/^#/, '');
    expect(parseHash('#' + hash)).toEqual({ route: 'read', file: p });
  });
});

describe('Recents: список', () => {
  it('запрос /api/recent на mount; строки: basename, директория, давность', async () => {
    const { fetchImpl } = recents({ ok: true, data: ROWS });
    await settle();
    expect(String((fetchImpl as unknown as { mock: { calls: string[][] } }).mock.calls[0][0])).toBe('/api/recent');

    const items = screen.getAllByTestId('recent-item');
    expect(items).toHaveLength(3);
    expect(items[0].getAttribute('href')).toBe('#/read?file=' + encodeURIComponent(ROWS[0].path));
    expect(items[0].textContent).toContain('guide.md');
    expect(items[0].textContent).toContain('2 мин назад');
    expect(items[1].textContent).toContain('отчёт.markdown');
    expect(items[1].textContent).toContain('3 ч назад');
    // 40 дней — уже дата, а не «40 дн назад»
    expect(items[2].textContent).toMatch(/2026-\d{2}-\d{2}/);
  });

  it('полный путь виден (title), чтобы не путать одноимённые файлы', async () => {
    recents({ ok: true, data: ROWS });
    await settle();
    expect(screen.getAllByTestId('recent-item')[0].getAttribute('title')).toBe(ROWS[0].path);
  });

  it('свежие первыми: порядок coming из сервера, не пересортирован', async () => {
    recents({ ok: true, data: ROWS });
    await settle();
    const hrefs = screen.getAllByTestId('recent-item').map((el) => el.getAttribute('href'));
    expect(hrefs).toEqual(ROWS.map((r) => readHref(r.path)));
  });

  it('строка — настоящая <a> на маршрут чтения (навигацию делает браузер)', async () => {
    recents({ ok: true, data: ROWS });
    await settle();
    const link = screen.getAllByTestId('recent-item')[1];
    expect(link.tagName).toBe('A');
    expect(link.getAttribute('href')).toBe('#/read?file=' + encodeURIComponent(ROWS[1].path));
    // jsdom не ходит по hash-ссылке сам: сквозная проверка клика — в App.test
  });
});

describe('Recents: пусто и ошибка', () => {
  it('пустой список → подсказка про `sr файл.md` в терминале Orca', async () => {
    recents({ ok: true, data: [] });
    await settle();
    const hint = screen.getByTestId('recents-empty');
    expect(hint.textContent).toContain('sr файл.md');
    expect(hint.textContent).toContain('терминале Orca');
    expect(screen.queryAllByTestId('recent-item')).toHaveLength(0);
  });

  it('ошибка API → причина + «Обновить», а не пустой экран', async () => {
    recents({ ok: false, status: 0, code: 'network' });
    await settle();
    expect(screen.getByTestId('recents-error').textContent).toContain('демон недоступен');
    expect(screen.queryAllByTestId('recent-item')).toHaveLength(0);
  });

  it('404 — та же error-ветка', async () => {
    recents({ ok: false, status: 404, code: 'not_found' });
    await settle();
    expect(screen.getByTestId('recents-error')).toBeTruthy();
  });
});

describe('Recents: кнопка «Обновить»', () => {
  it('повторный fetch по клику; список перерисован', async () => {
    let rows: RecentEntry[] = ROWS;
    const fetchImpl: FetchImpl = vi.fn(async () => fakeRes(rows));
    render(<Recents fetchImpl={fetchImpl} />);
    await settle();
    expect(screen.getAllByTestId('recent-item')).toHaveLength(3);

    rows = [ROWS[0]];
    fireEvent.click(screen.getByTestId('recents-refresh'));
    await settle();
    expect(screen.getAllByTestId('recent-item')).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('«Обновить» есть и на пустом экране, и на ошибке', async () => {
    const a = render(<Recents fetchImpl={vi.fn(async () => fakeRes([]))} />);
    await settle();
    expect(screen.getByTestId('recents-refresh')).toBeTruthy();
    a.unmount();

    render(<Recents fetchImpl={vi.fn(async () => fakeRes({ error: 'not_found' }, 404))} />);
    await settle();
    expect(screen.getByTestId('recents-refresh')).toBeTruthy();
  });

  it('пока ответ не пришёл — статус «ищем…», повторный клик не плодит параллельных запросов', async () => {
    let resolve!: (r: Response) => void;
    const fetchImpl: FetchImpl = vi.fn(() => new Promise<Response>((r) => (resolve = r)));
    render(<Recents fetchImpl={fetchImpl} />);
    await settle();
    expect(screen.getByTestId('recents-status').textContent).toBe('ищем…');

    fireEvent.click(screen.getByTestId('recents-refresh'));
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(1); // в полёте — не дублим

    resolve(fakeRes(ROWS));
    await settle();
    expect(screen.getAllByTestId('recent-item')).toHaveLength(3);
    expect(screen.queryByTestId('recents-status')).toBeNull();
  });
});

describe('Recents: CSS', () => {
  it('живёт в <style> компонента и использует токены палитры', async () => {
    recents({ ok: true, data: ROWS });
    await settle();
    const style = document.querySelector('style[data-recents]');
    expect(style).toBeTruthy();
    expect(style!.textContent).toContain('.rec-item');
    expect(RECENTS_CSS).toContain('var(--panel)');
    expect(RECENTS_CSS).toContain('prefers-reduced-motion');
  });

  // Находка приёмки: экран #/ центрируется в ряд с панелью (.app min(92vw,900px),
  // см. Chrome.test) — обязан иметь ту же ширину, иначе на широком вьюпорте
  // список уже панели. Узкие вьюпорты (Orca split) не меняются: выигрывает 92vw.
  it('CSS: .recents растёт с вьюпортом — min(92vw,var(--appw,900px)), старого капа 560px нет', () => {
    expect(RECENTS_CSS).toContain('.recents{width:min(92vw,var(--appw,900px));');
    expect(RECENTS_CSS).not.toContain('min(560px,94vw)');
  });
});
